import type { Database } from "bun:sqlite";
import {
  type ArtifactRef,
  type ExitTicket,
  type Item,
  type JudgeDeferred,
  type JudgeRequest,
  type JudgeSubmitResult,
  type JudgeVerdict,
  type MountArtifact,
  type Provenance,
  REVIEW_VERSION,
  type ReviewStarted,
  type ReviewStep,
  type Signal,
} from "@tuitor/schemas";
import type { Canvas } from "./canvas";
import { grade, gradeOfOutcome } from "./grader";
import type { Clock, Registrar, Result } from "./registrar";
import { ok, refuse } from "./registrar";

// The Conductor (CONTEXT; doc 6 §8): the small mechanical module that runs review sessions
// when no AI is attached. It lives in tuitord behind Dispatch like everything else, and is
// driven entirely by Dispatch calls from the renderer — no agent process is involved, and a
// review session attaches no agent client (Digests have no subscriber, which is fine, doc 6
// §8 decision 5). It owns queue ordering (the interleaving mandate), issues the mounts via
// the Canvas, applies the stop rule, queues judge-deferred Items, and composes the exit
// ticket at session close.
//
// The clock is injected (ADR-0010): the Conductor reads the same in-flight `nowMs` Dispatch
// hands the Registrar, so a recorded review session replays byte-identically.
//
// Live review state (the interleaved queue, the cursor, what was reviewed well vs struggled)
// is in-memory, keyed by session — a review in progress is ephemeral, like Canvas mount
// state. The one piece that must outlive a daemon restart, the judge-deferred queue, is a
// SQLite table (decision 4), so it is never dropped.

// The stop rule (doc 6 §8 decision 3): a review session ends when the interleaved queue is
// drained or this many Items have been served, whichever comes first — a bounded sitting,
// never an unbounded drain. The cap is mechanical and fixed in v0.1 (no struggle-driven
// early stop until v0.2).
const MAX_ITEMS_PER_SESSION = 20;

// The full judge_deferred column set, in row order, shared by every full-row SELECT below
// (only the WHERE clauses differ). One list, so the column order can never drift between reads.
const JUDGE_DEFERRED_COLS =
  "id, item_id, session_id, response, deferred_ms, notes, tainted, activity_id";

// The renderer addresses each mounted review Item by a stable per-session handle. One mount
// at a time (the Conductor unmounts the previous before mounting the next), so a single
// reused handle is correct and keeps the Canvas table to one live review mount.
const REVIEW_HANDLE = "review";

type LiveReview = {
  queue: Item[];
  cursor: number;
  served: number;
  current?: Item;
  reviewedWell: string[];
  struggled: string[];
};

export class Conductor {
  private readonly live = new Map<string, LiveReview>();

  constructor(
    private readonly db: Database,
    private readonly reg: Registrar,
    private readonly canvas: Canvas,
    private readonly clock: Clock,
  ) {}

  // startReview: build the interleaved due queue for the session and arm the live state. Due
  // Items are picked via the Registrar (scheduled-only, FSRS-due at the injected clock) and
  // interleaved across related Concepts — consecutive Items never share a Concept when a due
  // alternative exists (the interleaving mandate, doc 5). Zero due Items is a clean empty
  // queue, not a Refusal. Starting a review that is already live re-arms it (idempotent
  // restart), which also discards any half-mounted previous queue.
  startReview(session: string, items?: Item[]): Result<ReviewStarted> {
    // A normal review interleaves the FSRS-due queue; a recap passes an explicit, already-
    // ordered Item list (the cold-resume bookend, composed due-first then recent). Both drive
    // the same next/submit/finish machinery.
    const queue = items ? items : interleaveByConcept(this.reg.dueReviews(this.clock()));
    this.canvas.unmount(session, REVIEW_HANDLE); // clear any prior review mount; ignore miss
    this.live.set(session, {
      queue,
      cursor: 0,
      served: 0,
      reviewedWell: [],
      struggled: [],
    });
    return ok({ version: REVIEW_VERSION, session, queued: queue.length });
  }

  // Compose the cold-resume recap quiz (ADR-0013): the due Items first (interleaved across
  // Concepts, the standing ordering mandate), then the most recent Items to fill up to `want`,
  // skipping any already pulled in as due. The result is at most `want` Items and may be shorter
  // — fewer eligible Items yields a shorter recap, never padding, and zero eligible yields an
  // empty recap (a returning learner with no memory yet just starts fresh). Pure read; the
  // injected clock drives `dueReviews`, nothing ambient. `track` scopes the recap to the Track
  // being resumed (CONTEXT: cold resume re-enters a Track) — without it a multi-Track learner's
  // recap would leak Items from other Tracks. The cross-Track Review session does not use this.
  recapQueue(want: number, track?: string): Item[] {
    if (want <= 0) return [];
    const due = interleaveByConcept(this.reg.dueReviews(this.clock(), track));
    const picked: Item[] = [];
    const seen = new Set<string>();
    for (const item of due) {
      if (picked.length >= want) break;
      picked.push(item);
      seen.add(item.id);
    }
    if (picked.length < want) {
      for (const item of this.reg.recentItems(want, track)) {
        if (picked.length >= want) break;
        if (seen.has(item.id)) continue;
        picked.push(item);
        seen.add(item.id);
      }
    }
    return picked;
  }

  // next: advance to the next queued Item, mount its stored artifactRef through the Canvas,
  // and report it. The stop rule fires here: a drained queue or the per-session cap returns
  // `done`. A scene-ref Item that cannot be resolved offline (v0.1 stores no Scenes by id)
  // degrades — it is skipped and the queue advances, never a crash (the degradation ladder
  // lands on the next Item).
  next(session: string): Result<ReviewStep> {
    const r = this.live.get(session);
    if (!r) {
      return refuse("next", `no review in progress for session ${session}`, [
        { method: "startReview", description: "start a review before advancing it" },
      ]);
    }
    this.canvas.unmount(session, REVIEW_HANDLE); // release the previous Item's mount
    r.current = undefined;
    while (r.cursor < r.queue.length && r.served < MAX_ITEMS_PER_SESSION) {
      const item = r.queue[r.cursor];
      r.cursor += 1;
      if (item === undefined) continue;
      const artifact = artifactOf(item.artifactRef);
      if (!artifact) continue; // unresolvable Scene ref offline: skip, advance the queue
      const mounted = this.canvas.mount(session, REVIEW_HANDLE, artifact, "flow");
      if (!mounted.ok) continue; // a mount the Canvas refuses is skipped, never fatal
      r.served += 1;
      r.current = item;
      return ok({
        version: REVIEW_VERSION,
        done: false,
        item: item.id,
        handle: REVIEW_HANDLE,
        prompt: item.prompt,
        artifactRef: item.artifactRef,
        remaining: r.queue.length - r.cursor,
      });
    }
    return ok({ version: REVIEW_VERSION, done: true });
  }

  // submit: grade the answer to the currently-mounted Item. Submitting for any Item other
  // than the one `next` mounted is a Refusal (the caller's model of the session is wrong —
  // steer it, don't grade the wrong card). Offline-gradeable Items (deterministic, self-
  // asserted) are recorded through the Registrar, which grades and reschedules via FSRS in
  // one transaction. Judged Items cannot be graded without a model, so the raw response is
  // queued for grade-on-reconnect (decision 4) — never graded here, never dropped.
  submit(session: string, signal: Signal): Result<{ deferred: boolean }> {
    const r = this.live.get(session);
    if (!r) {
      return refuse("submit", `no review in progress for session ${session}`, [
        { method: "startReview", description: "start a review before submitting to it" },
      ]);
    }
    if (signal.kind !== "attempted") {
      return refuse("submit", `review submit accepts only an attempted Signal, got ${signal.kind}`);
    }
    if (!r.current) {
      return refuse("submit", "no Item is currently mounted; call next first", [
        { method: "next", description: "mount the next due Item before submitting" },
      ]);
    }
    if (signal.item !== r.current.id) {
      return refuse(
        "submit",
        `submit targets ${signal.item} but ${r.current.id} is mounted; submit for the mounted Item`,
        [{ method: "submit", description: `submit an answer for mounted Item ${r.current.id}` }],
      );
    }
    const item = r.current;
    if (item.graderType === "judged") {
      // The learner's response is text born in this review session, so the queue row carries its
      // birth-session taint (ADR-0020) — a verdict graded later under this row inherits it. The
      // judge will grade it on reconnect (or, below confidence, hand it back to the learner).
      this.enqueueDeferred(item.id, session, signal.response, signal.activity);
      return ok({ deferred: true });
    }
    const recorded = this.reg.record(signal, session);
    if (!recorded.ok) return recorded;
    const rung = gradeOfOutcome(signal.outcome, signal.hintsUsed);
    if (rung === "good" || rung === "easy") r.reviewedWell.push(item.id);
    else r.struggled.push(item.id);
    return ok({ deferred: false });
  }

  // finish: close the review session. Unmount whatever is showing, compose the exit ticket
  // mechanically (Items reviewed well first, struggled Items as the fallback when nothing was
  // newly solid, an empty ticket when nothing is eligible at all), drop the live state, and
  // close the underlying session through the Registrar (flushing any open Activities). The
  // ticket is a return value; an abandoned session that never calls finish simply has none.
  finish(session: string): Result<ExitTicket> {
    const r = this.live.get(session);
    this.canvas.unmount(session, REVIEW_HANDLE);
    this.live.delete(session);
    this.reg.closeSession(session);
    if (!r) {
      return refuse("finish", `no review in progress for session ${session}`, [
        { method: "startReview", description: "start a review before finishing it" },
      ]);
    }
    const ticket = composeExitTicket(session, r.reviewedWell, r.struggled);
    return ok(ticket);
  }

  // Close a lesson session with its exit ticket (CONTEXT: exit ticket; roadmap 01 "exit-ticket
  // trigger at session close, composition in the Conductor"). The ticket is composed from the
  // Items newly ratified this sitting — "what you just learned" — the retrieval bookend to the
  // cold-resume recap. Then the underlying Session is closed through the Registrar (flushing any
  // open Activities). A sitting where nothing was ratified yields an empty ticket, which is
  // correct: an exit ticket at the close of a session where nothing happened is simply empty,
  // never a Refusal and never a crash. This is the lesson-session bookend; the review-session
  // bookend is `finish`.
  closeSessionWithTicket(session: string): Result<ExitTicket> {
    const ratified = this.reg.ratifiedItemsOfSession(session).map((i) => i.id);
    this.reg.closeSession(session);
    const ticket: ExitTicket =
      ratified.length > 0
        ? { version: REVIEW_VERSION, session, items: ratified, source: "ratified" }
        : { version: REVIEW_VERSION, session, items: [], source: "empty" };
    return ok(ticket);
  }

  // The provenance of every Item currently armed in a session's live review/recap queue.
  // A review or recap loads tainted-origin Items into the session the moment the queue is
  // built (startReview/startRecap), and serves them as the learner advances — so the session
  // has consumed that text even though `startReview` returns only a count. Dispatch reads this
  // to propagate memory-out taint (ADR-0020), covering what the session consumed, not just the
  // response payload (finding). Empty for a session with no live review.
  queueProvenance(session: string): Provenance[] {
    return this.live.get(session)?.queue.map((i) => i.provenance) ?? [];
  }

  // Enqueue a LIVE explain-back attempt for the judge (v0.2; prerequisites §3, roadmap 02). A judged
  // Item answered in a lesson (not a review) enqueues onto the SAME judge_deferred queue — KEEP IT
  // SIMPLE, one queue. Whether a judge is connected or not, the response is queued: the judge drains
  // it when present, and when none is connected it simply waits (the v0.1 defer behavior unchanged —
  // review/lesson never waits on a model, deferral is the default, not an error). A non-judged Item
  // is a Refusal (only judged Items go to the judge). The response is text born in `session`, so the
  // row carries that birth-session taint (ADR-0020).
  enqueueJudge(
    item: string,
    session: string,
    response: string,
    activity?: string,
  ): Result<{ deferred: true }> {
    const stored = this.reg.itemState(item);
    if (!stored) return refuse("submitExplainBack", `no such item ${item}`);
    if (stored.graderType !== "judged") {
      return refuse(
        "submitExplainBack",
        `item ${item} is not a judged Item; only explain-backs go to the judge`,
      );
    }
    this.enqueueDeferred(item, session, response, activity ?? null);
    return ok({ deferred: true });
  }

  // The persisted judge-deferred queue (decision 4): the queued judged attempts BORN IN `session`, in
  // arrival order. A row with `notes` was judged below the confidence floor and handed back to the
  // learner; the renderer shows those notes beside the self-grade. Scoped to the calling session — a
  // deferred explain-back belongs to the learner who attempted it, so a clean lesson on one topic never
  // surfaces (or is tainted by) an unrelated session's explain-back card (finding). The judge's own
  // global drain is `judgeNext`, which is unscoped; THIS is the renderer's per-session read. The notes
  // text is text-bearing (ADR-0020) — the row's `tainted` flag carries the graded session's provenance,
  // propagated when the notes read out (deferredProvenance, same session scope).
  judgeDeferred(session: string): JudgeDeferred[] {
    return this.db
      .query<JudgeDeferredRow, [string]>(
        `SELECT ${JUDGE_DEFERRED_COLS} FROM judge_deferred WHERE session_id = ? ORDER BY id`,
      )
      .all(session)
      .map((row) => this.rowToDeferred(row));
  }

  // judgeNext (v0.2; prerequisites §3): hand the connected judge client the next unit of work, or
  // null when the queue holds none. The queue IS the durable judge_deferred table (KEEP IT SIMPLE:
  // one queue — live explain-backs and offline-review deferrals both enqueue here). Skipped rows
  // (never served, left in the queue): a row already judged-but-deferred (notes present — the learner
  // owes the self-grade, not the judge), and a row whose Item carries NO rubric or has vanished — an
  // explain-back without a rubric ALWAYS defers to the learner (prerequisites §3), so the judge never
  // sees it. The first judgeable row is served with its Item, prompt, and rubric resolved from the
  // Registrar; reading the Item out is a memory-out load, but the judge process is the reader, not a
  // learner session, so taint propagation is the renderer's read paths, not this one.
  judgeNext(): Result<JudgeRequest | null> {
    const rows = this.db
      .query<JudgeDeferredRow, []>(
        `SELECT ${JUDGE_DEFERRED_COLS} FROM judge_deferred WHERE notes IS NULL ORDER BY id`,
      )
      .all();
    for (const row of rows) {
      const item = this.reg.itemState(row.item_id);
      const rubric = item?.body.format === "explain_back" ? item.body.judgeRubric : undefined;
      if (!item || !rubric) continue; // rubric-absent or vanished Item: always defer to the learner
      return ok({
        version: REVIEW_VERSION,
        id: row.id,
        item,
        prompt: item.prompt,
        rubric,
        response: row.response,
        session: row.session_id,
      });
    }
    return ok(null);
  }

  // judgeSubmit (v0.2; prerequisites §3, plans/08): apply the judge's verdict to the queued row
  // named by `id`. Two outcomes, never a model in either:
  //   - confidence >= the rubric floor: grade through the ordinary record() path as a judged
  //     attempt (wrong→Again, gaps→Hard, solid→Good; the Grader's judged strategy), carrying the rationale +
  //     misconception in the GradeReport, and DELETE the row — both in one transaction, so a row is
  //     graded and removed atomically (a kill mid-drain leaves no half-graded row; the property is
  //     "deleted exactly once").
  //   - confidence < the floor: do NOT grade. Write the judge's notes onto the row (rationale +
  //     misconception tags, stamped with the graded session's provenance) and KEEP it for the learner
  //     to self-grade with those notes shown. A guessing judge corrupts months of scheduling, so the
  //     floor is load-bearing (plans/08): below it, the learner decides.
  // A verdict for an unknown/already-resolved id is a Refusal (the judge's view of the queue is
  // stale — steer it, never grade a phantom). A row already deferred (notes present) is also
  // Refused: it now belongs to the learner, the judge may not re-grade it.
  judgeSubmit(verdictId: number, verdict: JudgeVerdict): Result<JudgeSubmitResult> {
    const row = this.db
      .query<JudgeDeferredRow, [number]>(
        `SELECT ${JUDGE_DEFERRED_COLS} FROM judge_deferred WHERE id = ?`,
      )
      .get(verdictId);
    if (!row) {
      return refuse("judgeSubmit", `no deferred judge row ${verdictId}`, [
        { method: "judgeNext", description: "poll for the next judgeable row" },
      ]);
    }
    if (row.notes !== null) {
      return refuse(
        "judgeSubmit",
        `row ${verdictId} was already deferred to the learner; the judge may not re-grade it`,
        [{ method: "judgeNext", description: "poll for the next judgeable row" }],
      );
    }
    const item = this.reg.itemState(row.item_id);
    const rubric = item?.body.format === "explain_back" ? item.body.judgeRubric : undefined;
    const provenance: Provenance = {
      sessionId: row.session_id,
      tainted: row.tainted === 1,
    };
    // The judged strategy of the Grader owns the policy here: the confidence-floor defer (no rubric, or
    // confidence below its floor → defer to the learner) AND the verdict→GradeReport assembly on a
    // confident grade. The Conductor keeps only the PERSISTENCE tails — write notes + keep the row on a
    // defer, record + delete the row on a grade — so this whole grade-mapping decision lives in one
    // module (grader.ts), not duplicated here (ADR-0012; audit §4 candidate C).
    const outcome = grade({ graderType: "judged", verdict, rubric });
    // Defer to the learner: annotate the row and keep it. No grade, no delete — the learner now owns
    // the self-grade with the judge's notes shown.
    if (!outcome.graded) {
      const notes = {
        rationale: verdict.rationale,
        misconceptions: verdict.misconceptions,
        provenance,
      };
      this.db
        .query("UPDATE judge_deferred SET notes = ? WHERE id = ?")
        .run(JSON.stringify(notes), verdictId);
      return ok({ version: REVIEW_VERSION, graded: false, notes });
    }
    // Confident: grade through the Registrar as a judged attempt and delete the row, atomically. The
    // GradeReport (with rationale + misconception) is the one the Grader produced.
    const report = outcome.report;
    const signal: Signal = {
      kind: "attempted",
      item: row.item_id,
      // The attempt's original Activity, carried on the row (the grade_reports/item_attempts FK
      // needs a real Activity). A row with no Activity (a live enqueue that supplied none) records
      // the attempt with no Activity attribution — recordAttempt's FK column is nullable.
      activity: row.activity_id ?? "",
      response: row.response,
      outcome: { adapter: "judged", report },
      hintsUsed: 0,
      context: "review",
    };
    return this.db.transaction((): Result<JudgeSubmitResult> => {
      const recorded = this.reg.record(signal, row.session_id);
      if (!recorded.ok) return recorded;
      this.db.query("DELETE FROM judge_deferred WHERE id = ?").run(verdictId);
      return ok({ version: REVIEW_VERSION, graded: true, grade: report.fsrsGrade });
    })();
  }

  // The learner's self-grade on a deferred-to-learner explain-back (v0.2): the judge's notes are
  // shown beside the two-button self-grade (the flashcard affordance), and the learner's grade is
  // recorded as an ordinary self_asserted attempt — with the judge's rationale logged in the
  // GradeReport — then the row is deleted. This is the OTHER path that deletes a row, and it deletes
  // it exactly once (a row already resolved is a Refusal). Only a row the judge actually deferred
  // (notes present) is self-gradeable here; a row still awaiting the judge is Refused (steer the
  // caller to wait for the judge, never let the learner pre-empt a confident grade).
  judgeSelfGrade(
    verdictId: number,
    selfGrade: "again" | "hard" | "good" | "easy",
  ): Result<{ graded: true }> {
    const row = this.db
      .query<JudgeDeferredRow, [number]>(
        `SELECT ${JUDGE_DEFERRED_COLS} FROM judge_deferred WHERE id = ?`,
      )
      .get(verdictId);
    if (!row) {
      return refuse("judgeSelfGrade", `no deferred judge row ${verdictId}`);
    }
    if (row.notes === null) {
      return refuse(
        "judgeSelfGrade",
        `row ${verdictId} has not been judged yet; the judge may still grade it`,
        [{ method: "judgeNext", description: "let the connected judge grade it first" }],
      );
    }
    const notes = JSON.parse(row.notes) as { rationale: string; misconceptions: string[] };
    const signal: Signal = {
      kind: "attempted",
      item: row.item_id,
      activity: row.activity_id ?? "",
      response: row.response,
      outcome: { adapter: "self_asserted", selfGrade },
      hintsUsed: 0,
      context: "review",
    };
    return this.db.transaction(() => {
      const recorded = this.reg.record(signal, row.session_id);
      if (!recorded.ok) return recorded;
      // The judge's rationale is logged alongside the self-grade so the offloading record carries why
      // the learner was asked to self-grade (the judge was unsure) — a grade_reports row purely for
      // the log, never scheduling-affecting (record() already did the FSRS update on the signal).
      this.db
        .query(
          `INSERT INTO grade_reports (item_id, activity_id, recorded_ms, raw, fsrs_grade, scheduled)
           VALUES (?, NULL, ?, ?, ?, 0)`,
        )
        .run(
          row.item_id,
          this.clock(),
          JSON.stringify({ judgeDeferredRationale: notes.rationale }),
          selfGrade,
        );
      this.db.query("DELETE FROM judge_deferred WHERE id = ?").run(verdictId);
      return ok({ graded: true as const });
    })();
  }

  // The birth provenance of the judge-deferred rows `session` reads through judgeDeferred: the learner's
  // `response` is text born in the row's `session_id` and carries that session's taint, present from the
  // moment the row is enqueued — before any judge runs, and whether or not notes were ever attached
  // (ADR-0020). Scoped to the SAME session judgeDeferred serves (the row's session_id == the reader), so
  // a born-tainted explain-back re-taints its own owning session on read-out, and no session is tainted
  // by an unrelated session's deferred row it never sees (finding). Dispatch reads this to propagate the
  // memory-out taint of the rows it surfaced.
  deferredProvenance(session: string): Provenance[] {
    return this.db
      .query<{ session_id: string; tainted: number }, [string]>(
        "SELECT session_id, tainted FROM judge_deferred WHERE session_id = ?",
      )
      .all(session)
      .map((row) => ({ sessionId: row.session_id, tainted: row.tainted === 1 }));
  }

  private rowToDeferred(row: JudgeDeferredRow): JudgeDeferred {
    return {
      version: REVIEW_VERSION,
      id: row.id,
      item: row.item_id,
      session: row.session_id,
      response: row.response,
      deferredMs: row.deferred_ms,
      notes: row.notes ? (JSON.parse(row.notes) as JudgeDeferred["notes"]) : undefined,
    };
  }

  // The single judge_deferred enqueue (KEEP IT SIMPLE: one queue). The response is text born in
  // `session`, so the row carries that birth-session taint (ADR-0020); the deferral timestamp comes
  // from the injected clock so a recorded session replays byte-identically.
  private enqueueDeferred(
    item: string,
    session: string,
    response: string,
    activity: string | null,
  ) {
    this.db
      .query(
        "INSERT INTO judge_deferred (item_id, session_id, response, deferred_ms, tainted, activity_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        item,
        session,
        response,
        this.clock(),
        this.reg.sessionRestricted(session) ? 1 : 0,
        activity,
      );
  }
}

type JudgeDeferredRow = {
  id: number;
  item_id: string;
  session_id: string;
  response: string;
  deferred_ms: number;
  notes: string | null;
  tainted: number;
  activity_id: string | null;
};

// Exit-ticket composition (doc 6 §8 decision 3): reviewed-well Items first (reinforce the
// win), struggled Items as the fallback, an empty ticket when neither exists. Order within a
// bucket follows arrival order — deterministic, no clock or randomness.
function composeExitTicket(
  session: string,
  reviewedWell: string[],
  struggled: string[],
): ExitTicket {
  if (reviewedWell.length > 0) {
    return { version: REVIEW_VERSION, session, items: reviewedWell, source: "reviewed_well" };
  }
  if (struggled.length > 0) {
    return { version: REVIEW_VERSION, session, items: struggled, source: "struggled" };
  }
  return { version: REVIEW_VERSION, session, items: [], source: "empty" };
}

// Map an Item's stored artifactRef to a Canvas mount artifact. A prefab ref carries its own
// props (self-contained, mountable offline). A scene ref carries only a sceneId, and v0.1
// stores no Scenes by id, so it cannot be resolved with no model — returned as undefined so
// `next` skips it (the degradation ladder), never crashes.
function artifactOf(ref: ArtifactRef): MountArtifact | undefined {
  if (ref.artifact === "prefab") {
    return { kind: "prefab", name: ref.name, props: ref.props };
  }
  return undefined;
}

// Interleave due Items so consecutive Items never share a Concept when a due alternative
// exists (the interleaving mandate, doc 5). Round-robin across Concept buckets: repeatedly
// take from the bucket with the most remaining Items whose Concept differs from the last one
// emitted. When every remaining Item shares the last-emitted Concept (all due Items on one
// Concept, or the tail of an interleaving), it degrades gracefully — it emits them rather
// than deadlocking. Deterministic: buckets and ties order by first-appearance, never by
// clock or randomness, so a due-date tie resolves the same way every replay.
function interleaveByConcept(due: Item[]): Item[] {
  // Each Item is bucketed by its first Concept link (Items link to ≥1 Concept). Bucket order
  // is first-appearance order in the due list, which is itself deterministic (dueReviews is a
  // stable SELECT), so the whole interleaving is replay-stable.
  const buckets = new Map<string, Item[]>();
  for (const item of due) {
    const concept = item.conceptLinks[0] ?? "";
    const bucket = buckets.get(concept);
    if (bucket) bucket.push(item);
    else buckets.set(concept, [item]);
  }
  const order = [...buckets.keys()];
  const result: Item[] = [];
  let last: string | undefined;
  const total = due.length;
  while (result.length < total) {
    // Prefer the non-empty bucket with the most remaining Items whose Concept differs from
    // the last emitted; fall back to any non-empty bucket when only the last Concept remains.
    let pick: string | undefined;
    let best = -1;
    for (const concept of order) {
      const bucket = buckets.get(concept);
      if (!bucket || bucket.length === 0 || concept === last) continue;
      if (bucket.length > best) {
        best = bucket.length;
        pick = concept;
      }
    }
    if (pick === undefined) {
      for (const concept of order) {
        const bucket = buckets.get(concept);
        if (bucket && bucket.length > 0) {
          pick = concept;
          break;
        }
      }
    }
    if (pick === undefined) break;
    const bucket = buckets.get(pick);
    const item = bucket?.shift();
    if (item) {
      result.push(item);
      last = pick;
    }
  }
  return result;
}

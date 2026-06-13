import type { Database } from "bun:sqlite";
import {
  type ArtifactRef,
  type ExitTicket,
  type Item,
  type JudgeDeferred,
  type MountArtifact,
  type Provenance,
  REVIEW_VERSION,
  type Refusal,
  type ReviewStarted,
  type ReviewStep,
  type Signal,
} from "@tuitor/schemas";
import type { Canvas } from "./canvas";
import { gradeFromOutcome } from "./fsrs";
import type { Clock, Registrar, Result } from "./registrar";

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

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}
function refuse<T>(
  refused: string,
  reason: string,
  permitted: Refusal["permitted"] = [],
): Result<T> {
  return { ok: false, refusal: { refused, reason, permitted } };
}

// The stop rule (doc 6 §8 decision 3): a review session ends when the interleaved queue is
// drained or this many Items have been served, whichever comes first — a bounded sitting,
// never an unbounded drain. The cap is mechanical and fixed in v0.1 (no struggle-driven
// early stop until v0.2).
const MAX_ITEMS_PER_SESSION = 20;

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
      this.db
        .query(
          "INSERT INTO judge_deferred (item_id, session_id, response, deferred_ms) VALUES (?, ?, ?, ?)",
        )
        .run(item.id, session, signal.response, this.clock());
      return ok({ deferred: true });
    }
    const recorded = this.reg.record(signal, session);
    if (!recorded.ok) return recorded;
    const grade = gradeFromOutcome(signal.outcome, signal.hintsUsed);
    if (grade === "good" || grade === "easy") r.reviewedWell.push(item.id);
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

  // The persisted judge-deferred queue (decision 4), surfaced at the next agent-attached
  // session for grade-on-reconnect. Read-only here; the agent path drains it in a later step.
  judgeDeferred(): JudgeDeferred[] {
    return this.db
      .query<{ item_id: string; session_id: string; response: string; deferred_ms: number }, []>(
        "SELECT item_id, session_id, response, deferred_ms FROM judge_deferred ORDER BY id",
      )
      .all()
      .map((row) => ({
        version: REVIEW_VERSION,
        item: row.item_id,
        session: row.session_id,
        response: row.response,
        deferredMs: row.deferred_ms,
      }));
  }
}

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

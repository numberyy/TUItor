import type { Database } from "bun:sqlite";
import {
  type AnswerParams,
  type ConceptLevel,
  type DueCard,
  type Exchange,
  type FsrsState,
  FsrsState as FsrsStateSchema,
  type LevelChange,
  Plan,
  type PlanEntry,
  type Question,
  Question as QuestionSchema,
  type Refusal,
  type Reply,
  Reply as ReplySchema,
  type ReviewCardParams,
  type ReviewCardResult,
  RowPhase as RowPhaseSchema,
  type RunLanguage,
  type SaveDraftParams,
  type SessionPosture,
  type ShowStepParams,
  type SkillMap,
  type TrackExport,
  type TrackSource,
  type TrackState,
  type TrackSummary,
  type TutorTurnParams,
  type UpdatePlanParams,
  type Verdict,
  Verdict as VerdictSchema,
} from "@tuitor/schemas";
import { schedule } from "./fsrs";
import {
  CARD_GRADE,
  cardsOf,
  endsIfCorrect,
  explainAllowed,
  finalOf,
  gradeChoice,
  gradeCode,
  gradeReply,
  lessonRows,
  levelChanges,
  levelsOf,
  makesCard,
  materializeSnippet,
  overallOf,
  phaseOf,
  placementLength,
  type RunTests,
  refuseTurn,
  retestAfterGrade,
  retestCard,
  retestCardAfterGrade,
  stepsAllowed,
  type TurnRow,
  trackConceptsOf,
  turnOwed,
  weakestOf,
  withGrade,
} from "./turn-rules";

// The Registrar (CONTEXT; doc 6 §1): the one module that owns all learner-memory writes and all
// academic rules. Lives in tuitord behind Dispatch. Pedagogy rules are preconditions here, never
// prompts (ADR-0005): turn-rules.ts checks every tutor turn, and the levels are computed from the
// record, never set by the model. A rule violation returns a structured Refusal carrying permitted
// alternatives — never an exception.
//
// The clock is constructor-injected (ADR-0010): no ambient Date.now anywhere, so recorded
// sessions replay byte-identically.

export type Clock = () => number;

export type Result<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}
export function refuse<T>(
  refused: string,
  reason: string,
  permitted: Refusal["permitted"] = [],
): Result<T> {
  return { ok: false, refusal: { refused, reason, permitted } };
}

// What `tuitor forget` removes with a Track (and what its dry run counts).
export type TrackCounts = { concepts: number; turns: number; sessions: number };

// The Tracks of quick questions (`tuitor ask`): every Session on them is in the answer posture. A Track
// that a course also uses is not one. They are no course: the course list leaves them out, and the
// daemon forgets them when their screen closes and when it starts.
const QUICK_TRACKS =
  "SELECT track_id FROM sessions GROUP BY track_id HAVING SUM(posture != 'answer') = 0";

export class Registrar {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  // --- Tracks and Sessions ------------------------------------------------------------

  openTrack(id: string, topic: string): void {
    this.db
      .query("INSERT INTO tracks (id, topic, created_ms) VALUES (?, ?, ?)")
      .run(id, topic, this.clock());
  }

  trackExists(track: string): boolean {
    return (
      this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM tracks WHERE id = ?")
        .get(track)?.n === 1
    );
  }

  openSession(id: string, track: string, posture: SessionPosture = "teach"): void {
    this.db
      .query("INSERT INTO sessions (id, track_id, posture, opened_ms) VALUES (?, ?, ?, ?)")
      .run(id, track, posture, this.clock());
  }

  sessionExists(session: string): boolean {
    return (
      this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM sessions WHERE id = ?")
        .get(session)?.n === 1
    );
  }

  closeSession(session: string): void {
    this.db.query("UPDATE sessions SET closed_ms = ? WHERE id = ?").run(this.clock(), session);
  }

  quickTracks(): string[] {
    return this.db
      .query<{ track_id: string }, []>(QUICK_TRACKS)
      .all()
      .map((row) => row.track_id);
  }

  // The Track a Session belongs to; null for an unknown session.
  trackOfSession(session: string): string | null {
    return (
      this.db
        .query<{ track_id: string }, [string]>("SELECT track_id FROM sessions WHERE id = ?")
        .get(session)?.track_id ?? null
    );
  }

  // Every Track, newest first, summarized from its skill map: the home screen's list, and the first
  // is what `tuitor model`, `resume` and `review` re-enter with no argument.
  tracks(nowMs = this.clock()): TrackSummary[] {
    return this.db
      .query<{ id: string }, []>(
        `SELECT id FROM tracks WHERE id NOT IN (${QUICK_TRACKS}) ORDER BY created_ms DESC, id`,
      )
      .all()
      .map(({ id }) => {
        const map = this.skillMap(id, nowMs);
        return {
          id,
          topic: map.topic,
          ...(map.overall !== undefined ? { overall: map.overall } : {}),
          complete: map.phase === "done",
          due: map.concepts.reduce((sum, c) => sum + c.due, 0),
        };
      });
  }

  // Delete a Track and everything under it, in one transaction: the cascade takes its Concepts,
  // turns and Sessions. The journal has no FK, so its rows are deleted first: those of the Track's
  // Sessions, and each other row that names the Track (a course list, the due cards, a review sitting
  // under another Track). Returns what it removed (the same counts countTrack previews).
  forgetTrack(track: string): Result<TrackCounts> {
    if (!this.trackExists(track)) return refuse("forgetTrack", `track ${track} does not exist`);
    return this.db.transaction(() => {
      const counts = this.trackCounts(track);
      this.db
        .query(
          `DELETE FROM journal WHERE session_id IN (SELECT id FROM sessions WHERE track_id = ?1)
             OR instr(request, ?2) OR instr(response, ?2)`,
        )
        .run(track, JSON.stringify(track));
      this.db.query("DELETE FROM tracks WHERE id = ?").run(track);
      return ok(counts);
    })();
  }

  // The counts a forget WOULD remove (the CLI dry run), or a Refusal if the Track does not exist.
  countTrack(track: string): Result<TrackCounts> {
    if (!this.trackExists(track)) return refuse("countTrack", `track ${track} does not exist`);
    return ok(this.trackCounts(track));
  }

  private trackCounts(track: string): TrackCounts {
    const count = (table: string): number =>
      this.db
        .query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM ${table} WHERE track_id = ?`)
        .get(track)?.n ?? 0;
    return { concepts: count("concepts"), turns: count("turns"), sessions: count("sessions") };
  }

  // --- The Socratic turn loop (spec 12 §6) -------------------------------------------
  //
  // The turn rows are the record; everything else is derived by turn-rules.ts. The plan rides turn 1.
  // Its subskills are Concepts with ids `<track>/<key>`, so the short keys the model uses cannot
  // collide across Tracks. A card is a turn row with an FSRS state; a re-test or a review is a new row
  // that names its card (retest_of).

  setTargetLevel(track: string, level: number): void {
    this.db.query("UPDATE tracks SET target_level = ? WHERE id = ?").run(level, track);
  }

  setTrackSources(track: string, sources: TrackSource[]): void {
    this.db.query("DELETE FROM track_sources WHERE track_id = ?").run(track);
    const insert = this.db.query(
      "INSERT INTO track_sources (track_id, path, language, content) VALUES (?, ?, ?, ?)",
    );
    for (const s of sources) insert.run(track, s.path, s.language, s.content);
  }

  trackSources(track: string): TrackSource[] {
    return this.db
      .query<{ path: string; language: string; content: string }, [string]>(
        "SELECT path, language, content FROM track_sources WHERE track_id = ? ORDER BY path",
      )
      .all(track);
  }

  private rawFocusConcept(track: string): string | undefined {
    return (
      this.db
        .query<{ concept_key: string }, [string]>(
          "SELECT concept_key FROM track_focus WHERE track_id = ?",
        )
        .get(track)?.concept_key ?? undefined
    );
  }

  // Resolve a user-supplied concept selector (canonical id or case-insensitive label) against a
  // Track's plan. Refuses if the track has no plan yet or no concept matches.
  resolveConcept(track: string, selector: string): Result<PlanEntry> {
    if (!this.trackExists(track)) return refuse("setFocus", `track ${track} does not exist`);
    const plan = this.turnPlan(track);
    if (plan.length === 0) {
      return refuse(
        "setFocus",
        "cannot focus a concept before the course has a plan — start the course first, then use /focus or tuitor model",
      );
    }
    const trimmed = selector.trim();
    const lower = trimmed.toLowerCase();
    const hit =
      plan.find((p) => p.id === trimmed) ??
      plan.find((p) => p.id.toLowerCase() === lower || p.label.toLowerCase() === lower) ??
      plan.find((p) => p.label.toLowerCase().includes(lower) || p.id.toLowerCase().includes(lower));
    if (!hit) {
      return refuse(
        "setFocus",
        `concept "${selector}" is not in the plan (${plan.map((p) => p.id).join(", ")})`,
      );
    }
    return ok(hit);
  }

  setFocus(track: string, concept: string | null): Result<{ focusConcept: string | null }> {
    if (!this.trackExists(track)) return refuse("setFocus", `track ${track} does not exist`);
    if (concept === null) {
      this.db.query("DELETE FROM track_focus WHERE track_id = ?").run(track);
      return ok({ focusConcept: null });
    }
    const resolved = this.resolveConcept(track, concept);
    if (!resolved.ok) return resolved;
    this.db
      .query("INSERT OR REPLACE INTO track_focus (track_id, concept_key) VALUES (?, ?)")
      .run(track, resolved.value.id);
    return ok({ focusConcept: resolved.value.id });
  }

  updatePlan(
    track: string,
    params: Pick<UpdatePlanParams, "add" | "remove">,
  ): Result<{ plan: PlanEntry[] }> {
    if (!this.trackExists(track)) return refuse("updatePlan", `track ${track} does not exist`);
    const plan = this.turnPlan(track);
    if (plan.length === 0) return refuse("updatePlan", "the course has no plan yet");
    const phase = phaseOf(plan, this.turnRows(track), this.targetLevel(track));
    if (phase === "final" || phase === "done") {
      return refuse(
        "updatePlan",
        `cannot edit the plan during ${phase === "done" ? "a finished course" : "the final test"}`,
      );
    }
    if (params.add === undefined && params.remove === undefined) {
      return refuse("updatePlan", "specify add or remove to edit the plan");
    }
    let next = [...plan];
    if (params.remove !== undefined) {
      if (!next.some((c) => c.id === params.remove)) {
        return refuse("updatePlan", `concept "${params.remove}" is not in the plan`);
      }
      if (next.length <= 4 && params.add === undefined) {
        return refuse("updatePlan", "a course plan must keep at least 4 concepts");
      }
      next = next.filter((c) => c.id !== params.remove);
    }
    if (params.add !== undefined) {
      if (next.some((c) => c.id === params.add?.id)) {
        return refuse("updatePlan", `concept "${params.add.id}" is already in the plan`);
      }
      if (next.length >= 10) {
        return refuse("updatePlan", "a course plan can hold at most 10 concepts");
      }
      next.push(params.add);
    }
    this.db.transaction(() => {
      if (params.add !== undefined) {
        this.db
          .query("INSERT OR IGNORE INTO concepts (id, track_id, label) VALUES (?, ?, ?)")
          .run(`${track}/${params.add.id}`, track, params.add.label);
      }
      if (params.remove !== undefined && this.rawFocusConcept(track) === params.remove) {
        this.db.query("DELETE FROM track_focus WHERE track_id = ?").run(track);
      }
      this.db
        .query("UPDATE turns SET plan = ? WHERE track_id = ? AND plan IS NOT NULL")
        .run(JSON.stringify(next), track);
    })();
    return ok({ plan: next });
  }

  // Record a `?` side clarification on the currently open lesson question so the daemon marks the
  // learner's subsequent answer on this turn as prompted (preserving the unprompted mastery rule).
  recordSideHelp(session: string): Result<{ turn: number }> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("sideQuestion", `session ${session} has no Track`);
    if (this.posture(session) !== "teach") {
      return refuse("sideQuestion", "side questions are only for lesson sittings");
    }
    const rows = this.turnRows(track);
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const phase = phaseOf(plan, rows, target);
    if (phase !== "teach") {
      return refuse(
        "sideQuestion",
        `side questions are disabled during ${phase} — answer the question or type "just tell me"`,
      );
    }
    const open = lessonRows(rows).at(-1);
    if (open === undefined || open.reply !== undefined) {
      return refuse("sideQuestion", "wait for the next question before asking a side question");
    }
    this.db
      .query(
        `INSERT INTO turn_side_help (track_id, turn_n, count) VALUES (?, ?, 1)
         ON CONFLICT(track_id, turn_n) DO UPDATE SET count = count + 1`,
      )
      .run(track, open.n);
    return ok({ turn: open.n });
  }

  exportTrack(track: string, nowMs = this.clock()): Result<TrackExport> {
    if (!this.trackExists(track)) return refuse("exportTrack", `track ${track} does not exist`);
    const map = this.skillMap(track, nowMs);
    const rows = this.turnRows(track);
    const labelOf = new Map(map.concepts.map((c) => [c.id, c.label]));
    const sources = this.trackSources(track).map(({ path, language }) => ({ path, language }));
    const latestVerdict = (n: number): { verdict?: Verdict; misconception?: string } => {
      const latest = rows.findLast(
        (r) => (r.n === n || r.retestOf === n) && r.verdict !== undefined,
      );
      return { verdict: latest?.verdict, misconception: latest?.misconception };
    };
    const cards = lessonRows(rows)
      .filter((r) => r.retestOf === undefined && r.verdict !== undefined)
      .map((r) => {
        const last = latestVerdict(r.n);
        return {
          turn: r.n,
          concept: r.question.concept,
          label: labelOf.get(r.question.concept) ?? r.question.concept,
          targetLevel: r.question.targetLevel,
          ...(last.verdict ? { verdict: last.verdict } : {}),
          ...(last.misconception ? { misconception: last.misconception } : {}),
          question: r.question,
          ...(r.explain ? { explain: r.explain } : {}),
        };
      });
    return ok({
      track,
      topic: map.topic,
      targetLevel: map.targetLevel,
      phase: map.phase,
      ...(map.overall !== undefined ? { overall: map.overall } : {}),
      exportedAtMs: nowMs,
      sources,
      concepts: map.concepts,
      cards,
    });
  }

  // The question JSON keeps the short Concept key the model used; concept_id holds the full id.
  private turnRows(track: string): TurnRow[] {
    return this.db
      .query<
        {
          n: number;
          phase: string;
          question: string;
          explain: string | null;
          draft: string | null;
          steps_seen: number;
          side_help: number;
          reply: string | null;
          verdict: string | null;
          misconception: string | null;
          retest_of: number | null;
          due_ms: number | null;
        },
        [string]
      >(
        `SELECT t.n, t.phase, t.question, t.explain, t.draft, t.steps_seen,
                COALESCE(h.count, 0) AS side_help,
                t.reply, t.verdict, t.misconception, t.retest_of, t.due_ms
         FROM turns t
         LEFT JOIN turn_side_help h ON h.track_id = t.track_id AND h.turn_n = t.n
         WHERE t.track_id = ? ORDER BY t.n`,
      )
      .all(track)
      .map((r): TurnRow => {
        return {
          n: r.n,
          phase: RowPhaseSchema.parse(r.phase),
          question: QuestionSchema.parse(JSON.parse(r.question)),
          ...(r.explain ? { explain: r.explain } : {}),
          ...(r.draft ? { draft: r.draft } : {}),
          ...(r.steps_seen > 0 ? { stepsSeen: r.steps_seen } : {}),
          ...(r.side_help > 0 ? { sideHelp: r.side_help } : {}),
          ...(r.reply ? { reply: ReplySchema.parse(JSON.parse(r.reply)) } : {}),
          ...(r.verdict ? { verdict: VerdictSchema.parse(r.verdict) } : {}),
          ...(r.misconception ? { misconception: r.misconception } : {}),
          ...(r.retest_of !== null ? { retestOf: r.retest_of } : {}),
          ...(r.due_ms !== null ? { dueMs: r.due_ms } : {}),
        };
      });
  }

  private turnPlan(track: string): PlanEntry[] {
    const row = this.db
      .query<{ plan: string }, [string]>(
        "SELECT plan FROM turns WHERE track_id = ? AND plan IS NOT NULL",
      )
      .get(track);
    return row ? Plan.parse(JSON.parse(row.plan)) : [];
  }

  private targetLevel(track: string): number {
    return (
      this.db
        .query<{ target_level: number }, [string]>("SELECT target_level FROM tracks WHERE id = ?")
        .get(track)?.target_level ?? 4
    );
  }

  // A Session's posture; undefined for an unknown session.
  posture(session: string): SessionPosture | undefined {
    return this.db
      .query<{ posture: SessionPosture }, [string]>("SELECT posture FROM sessions WHERE id = ?")
      .get(session)?.posture;
  }

  // Everything the agent and the renderer need about the loop, read in one call. `exchanges` holds the
  // most recent lesson questions, so no number of reviews pushes the open one out; the agent shows the
  // model at most the last 12.
  trackState(session: string, runnableLanguages?: RunLanguage[]): Result<TrackState> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("trackState", `session ${session} has no Track`);
    const topic = this.db
      .query<{ topic: string }, [string]>("SELECT topic FROM tracks WHERE id = ?")
      .get(track)?.topic;
    const rows = this.turnRows(track);
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const phase = phaseOf(plan, rows, target);
    const sources = this.trackSources(track);
    const concepts = trackConceptsOf(plan, rows, target);
    const rawFocus = this.rawFocusConcept(track);
    const focused =
      rawFocus !== undefined &&
      concepts.some((c) => c.id === rawFocus && (c.level < target || c.provisional !== undefined))
        ? rawFocus
        : undefined;
    return ok({
      track,
      topic: topic ?? track,
      posture: this.posture(session) ?? "teach",
      targetLevel: target,
      phase,
      placement: {
        asked: lessonRows(rows).filter((r) => r.phase === "placement").length,
        length: plan.length === 0 ? 0 : placementLength(plan.length),
      },
      final: finalOf(plan, rows, target),
      concepts,
      explainAllowed: explainAllowed(plan, rows, target),
      turns: rows.length,
      owed: phase !== "done" && turnOwed(rows),
      endsIfCorrect: endsIfCorrect(plan, rows, target),
      ...(retestAfterGrade(plan, rows, target) ? { retestAfterGrade: true } : {}),
      ...(focused ? { focusConcept: focused } : {}),
      ...(runnableLanguages && runnableLanguages.length > 2 ? { runnableLanguages } : {}),
      weakest: weakestOf(plan, rows),
      ...(sources.length > 0 ? { sources } : {}),
      exchanges: lessonRows(rows)
        .slice(-TRACK_STATE_EXCHANGES)
        .map((r) => exchangeOf(r, rows)),
    });
  }

  private levelsNow(track: string): ConceptLevel[] {
    return levelsOf(this.turnPlan(track), this.turnRows(track), this.targetLevel(track));
  }

  // A Track's skill map, by Track: no session needed, so `tuitor model` and home can read it.
  skillMap(track: string, nowMs = this.clock()): SkillMap {
    const rows = this.turnRows(track);
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const levels = levelsOf(plan, rows, target);
    const due = cardsOf(rows).filter((c) => c.dueMs <= nowMs);
    const topic = this.db
      .query<{ topic: string }, [string]>("SELECT topic FROM tracks WHERE id = ?")
      .get(track)?.topic;
    const rawFocus = this.rawFocusConcept(track);
    const focusConcept =
      rawFocus !== undefined && plan.some((p) => p.id === rawFocus) ? rawFocus : undefined;
    return {
      track,
      topic: topic ?? track,
      targetLevel: target,
      phase: phaseOf(plan, rows, target),
      overall: overallOf(levels, target),
      ...(focusConcept ? { focusConcept } : {}),
      concepts: levels.map((l) => {
        const on = rows.filter((r) => r.question.concept === l.id);
        return {
          ...l,
          due: due.filter((c) => c.question.concept === l.id).length,
          misconceptions: [...new Set(on.flatMap((r) => r.misconception ?? []))],
        };
      }),
    };
  }

  // A graded row makes a new card (an unprompted Check on a tutor question), or reschedules the card
  // it asked again. `rows` already hold the row's verdict.
  private settleCard(track: string, rows: TurnRow[], n: number, now: number): void {
    const row = rows.find((r) => r.n === n);
    if (row?.verdict === undefined) return;
    const grade = CARD_GRADE[row.verdict];
    const card = row.retestOf ?? n;
    let prev: FsrsState | undefined;
    if (row.retestOf !== undefined) {
      const stored = this.db
        .query<{ fsrs: string | null }, [string, number]>(
          "SELECT fsrs FROM turns WHERE track_id = ? AND n = ?",
        )
        .get(track, row.retestOf)?.fsrs;
      if (!stored) throw new Error(`turn ${row.retestOf} of ${track} is not a card`);
      prev = FsrsStateSchema.parse(JSON.parse(stored));
    } else if (!makesCard(rows, n)) {
      return;
    }
    const next = schedule(prev, grade, now);
    this.db
      .query("UPDATE turns SET fsrs = ?, due_ms = ? WHERE track_id = ? AND n = ?")
      .run(JSON.stringify(next), new Date(next.due).getTime(), track, card);
  }

  // A new row, turn `n`, that asks card `card` again (its question and Concept copied).
  private askAgain(
    track: string,
    session: string,
    n: number,
    card: number,
    phase: "teach" | "review",
    now: number,
  ): void {
    this.db
      .query(
        `INSERT INTO turns (track_id, n, session_id, phase, concept_id, question, asked_ms, retest_of)
         SELECT track_id, ?, ?, ?, concept_id, question, ?, n
         FROM turns WHERE track_id = ? AND n = ?`,
      )
      .run(n, session, phase, now, track, card);
  }

  // Record the model's turn after the teaching rules pass: the plan (first turn), the grade of the
  // last reply (and its card), and the new question — one transaction. A turn whose grade completes
  // the course has no question. A code question's tests run through `runTests`. Returns what it
  // changed on the skill map.
  recordTutorTurn(
    session: string,
    turn: TutorTurnParams,
    runTests: RunTests,
  ): Result<{ turn: number; changes: LevelChange[] }> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("tutorTurn", `session ${session} has no Track`);
    const rows = this.turnRows(track);
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const sources = this.trackSources(track);
    const reason = refuseTurn(plan, rows, target, turn, runTests, sources);
    if (reason !== undefined)
      return refuse("tutorTurn", reason, [
        { method: "tutorTurn", description: "send a corrected turn" },
      ]);
    const graded = withGrade(rows, turn.grade?.verdict);
    const phase = phaseOf(turn.plan ?? plan, graded, target);
    const before = levelsOf(plan, rows, target);
    const now = this.clock();
    const conceptId = (key: string) => `${track}/${key}`;
    this.db.transaction(() => {
      for (const p of turn.plan ?? []) {
        this.db
          .query("INSERT INTO concepts (id, track_id, label) VALUES (?, ?, ?)")
          .run(conceptId(p.id), track, p.label);
      }
      const last = lessonRows(rows).at(-1);
      if (turn.grade && last) {
        this.db
          .query("UPDATE turns SET verdict = ?, misconception = ? WHERE track_id = ? AND n = ?")
          .run(turn.grade.verdict, turn.grade.misconception ?? null, track, last.n);
        this.settleCard(track, graded, last.n, now);
      }
      const q = turn.question;
      if (q === undefined) {
        if (phase === "teach" && turn.grade) {
          const card = retestCardAfterGrade(plan, this.turnRows(track), target);
          if (card) this.askAgain(track, session, turn.turn, card.n, "teach", now);
        }
        return;
      }
      if (phase === "start" || phase === "done") return;
      let storedQuestion = q;
      if (q.sourceRef !== undefined) {
        const sliced = materializeSnippet(q.sourceRef, sources);
        if ("snippet" in sliced) storedQuestion = { ...q, snippet: sliced.snippet };
      }
      this.db
        .query(
          `INSERT INTO turns (track_id, n, session_id, phase, concept_id, plan, question, explain, asked_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          track,
          turn.turn,
          session,
          phase,
          conceptId(q.concept),
          turn.plan ? JSON.stringify(turn.plan) : null,
          JSON.stringify(storedQuestion),
          turn.explain ? turn.explain : null,
          now,
        );
    })();
    return ok({ turn: turn.turn, changes: levelChanges(before, this.levelsNow(track)) });
  }

  // Record the learner's reply to the open lesson question, graded by the daemon when it can be
  // (gradeReply): an option of a multiple-choice question, code (its tests run through `runTests`), and
  // "just tell me" on a test question. A graded reply settles its card, and may bring the app's own
  // re-test of another card (retestCard). An answer to another question than the open one is refused: the
  // learner did not see that question. When the tutor already owes a turn, nothing is recorded: the call
  // only wakes the tutor again (`recorded: false`), which is also how a failed turn retries.
  recordReply(
    session: string,
    { turn, ...answer }: AnswerParams,
    runTests: RunTests,
  ): Result<{ recorded: false } | { recorded: true; verdict?: Verdict; changes: LevelChange[] }> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("answer", `session ${session} has no Track`);
    const rows = this.turnRows(track);
    const last = lessonRows(rows).at(-1);
    if (last === undefined || turnOwed(rows)) return ok({ recorded: false });
    if (turn !== last.n) return refuse("answer", "the open question is not the one on your screen");
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const before = levelsOf(plan, rows, target);
    let reply: Reply;
    if (answer.kind === "code") {
      const task = last.question.code;
      if (task === undefined) return refuse("answer", "the open question is not a code question");
      const run = runTests(answer.code, task);
      if (run.infraError) {
        return refuse("answer", run.error ?? `${task.language} code runner is unavailable`);
      }
      reply = { ...answer, run };
    } else {
      reply = answer;
    }
    const graded = gradeReply(last, reply);
    if ("refuse" in graded) return refuse("answer", graded.refuse);
    const verdict = graded.verdict;
    const now = this.clock();
    this.db.transaction(() => {
      this.db
        .query(
          "UPDATE turns SET reply = ?, replied_ms = ?, verdict = ?, draft = NULL WHERE track_id = ? AND n = ?",
        )
        .run(JSON.stringify(reply), now, verdict ?? null, track, last.n);
      if (verdict === undefined) return;
      const replied = this.turnRows(track);
      this.settleCard(track, replied, last.n, now);
      const card = retestCard(plan, replied, target);
      if (card) this.askAgain(track, session, rows.length + 1, card.n, "teach", now);
    })();
    const changes = levelChanges(before, this.levelsNow(track));
    return ok({
      recorded: true,
      ...(verdict ? { verdict } : {}),
      changes,
    });
  }

  // Keep the learner's code for the open code question, or with no code drop what was kept. The turn
  // number keeps code from landing on a question that opened after it.
  saveDraft(session: string, { turn, code }: SaveDraftParams): Result<{ turn: number }> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("saveDraft", `session ${session} has no Track`);
    const last = lessonRows(this.turnRows(track)).at(-1);
    if (last?.n !== turn || last.reply !== undefined)
      return refuse("saveDraft", `question ${turn} is not the open question`);
    if (last.question.code === undefined)
      return refuse("saveDraft", `question ${turn} is not a code question`);
    this.db
      .query("UPDATE turns SET draft = ? WHERE track_id = ? AND n = ?")
      .run(code ?? null, track, turn);
    return ok({ turn });
  }

  // Open a step of the open question's solution. The daemon counts them, so the steps that the learner
  // saw stay part of the record when they quit and come back.
  showStep(session: string, { turn, step }: ShowStepParams): Result<{ turn: number }> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("showStep", `session ${session} has no Track`);
    const rows = this.turnRows(track);
    const last = lessonRows(rows).at(-1);
    if (last?.n !== turn || last.reply !== undefined)
      return refuse("showStep", `question ${turn} is not the open question`);
    const allowed = stepsAllowed(rows, last);
    if (step > allowed)
      return refuse("showStep", `step ${step} is for the learner to do (${allowed} can open)`);
    this.db
      .query("UPDATE turns SET steps_seen = MAX(steps_seen, ?) WHERE track_id = ? AND n = ?")
      .run(step, track, turn);
    return ok({ turn });
  }

  // The lesson question `turn`, if it is the one waiting for the learner's reply.
  openQuestion(session: string, turn: number): Question | undefined {
    const track = this.trackOfSession(session);
    if (track === null) return undefined;
    const last = lessonRows(this.turnRows(track)).at(-1);
    return last?.n === turn && last.reply === undefined ? last.question : undefined;
  }

  // The question of turn `n` of a Track (a card's question), if the turn exists.
  turnQuestion(track: string, n: number): Question | undefined {
    const row = this.db
      .query<{ question: string }, [string, number]>(
        "SELECT question FROM turns WHERE track_id = ? AND n = ?",
      )
      .get(track, n);
    return row ? QuestionSchema.parse(JSON.parse(row.question)) : undefined;
  }

  // The cards due now across every Track that still come back (`cardsOf`), for `tuitor review`: oldest
  // due first, no two in a row on the same Concept when another is due, at most `max`.
  dueCards(max: number, nowMs = this.clock()): DueCard[] {
    const scheduled = this.db
      .query<
        {
          track_id: string;
          topic: string;
          n: number;
          concept_id: string;
          label: string;
          question: string;
        },
        [number]
      >(
        `SELECT t.track_id, tr.topic, t.n, t.concept_id, c.label, t.question
         FROM turns t JOIN tracks tr ON tr.id = t.track_id JOIN concepts c ON c.id = t.concept_id
         WHERE t.due_ms IS NOT NULL AND t.due_ms <= ? ORDER BY t.due_ms, t.track_id, t.n`,
      )
      .all(nowMs);
    const kept = new Map(
      [...new Set(scheduled.map((r) => r.track_id))].map((track) => [
        track,
        new Set(cardsOf(this.turnRows(track)).map((c) => c.n)),
      ]),
    );
    const due = scheduled.filter((r) => kept.get(r.track_id)?.has(r.n));
    const picked: typeof due = [];
    while (due.length > 0 && picked.length < max) {
      const prev = picked.at(-1)?.concept_id;
      const i = Math.max(
        0,
        due.findIndex((r) => r.concept_id !== prev),
      );
      picked.push(...due.splice(i, 1));
    }
    return picked.map((r) => ({
      track: r.track_id,
      topic: r.topic,
      card: r.n,
      label: r.label,
      question: QuestionSchema.parse(JSON.parse(r.question)),
    }));
  }

  // The learner's answer to a review card: graded (by the daemon for a multiple-choice card and, by
  // running its tests through `runTests`, a code card; by the learner for a free one), recorded as a
  // review row of the card's Track, and the card rescheduled.
  reviewCard(session: string, p: ReviewCardParams, runTests: RunTests): Result<ReviewCardResult> {
    const rows = this.turnRows(p.track);
    const card = rows.find((r) => r.n === p.card);
    if (card?.dueMs === undefined)
      return refuse("reviewCard", `turn ${p.card} of ${p.track} is not a card`);
    const kind = card.question.kind;
    if (kind !== "free" && p.self !== undefined)
      return refuse("reviewCard", "the app grades this card, not the learner");
    if ((kind === "code") !== (p.reply.kind === "code"))
      return refuse(
        "reviewCard",
        kind === "code" ? "a code card is answered with code" : "only a code card takes code",
      );
    let reply: Reply;
    let verdict: Verdict | undefined;
    if (p.reply.kind === "code") {
      const task = card.question.code;
      if (task === undefined) return refuse("reviewCard", "this code card has no tests");
      const run = runTests(p.reply.code, task);
      if (run.infraError) {
        return refuse("reviewCard", run.error ?? `${task.language} code runner is unavailable`);
      }
      reply = { ...p.reply, run };
      verdict = gradeCode(run);
    } else if (kind === "mcq") {
      reply = p.reply;
      verdict = gradeChoice(card.question, p.reply.text);
      if (verdict === undefined)
        return refuse(
          "reviewCard",
          "pick one of the options: a letter, a number or the option text",
        );
    } else {
      if (p.self === undefined)
        return refuse("reviewCard", "a free card needs the learner's own grade (self)");
      reply = p.reply;
      verdict = p.self;
    }
    const plan = this.turnPlan(p.track);
    const target = this.targetLevel(p.track);
    const before = levelsOf(plan, rows, target);
    const now = this.clock();
    const n = rows.length + 1;
    this.db.transaction(() => {
      this.askAgain(p.track, session, n, p.card, "review", now);
      this.db
        .query(
          "UPDATE turns SET reply = ?, replied_ms = ?, verdict = ? WHERE track_id = ? AND n = ?",
        )
        .run(JSON.stringify(reply), now, verdict, p.track, n);
      this.settleCard(p.track, this.turnRows(p.track), n, now);
    })();
    return ok({
      verdict,
      changes: levelChanges(before, this.levelsNow(p.track)),
      ...(reply.kind === "code" ? { run: reply.run } : {}),
    });
  }
}

// How many recent lesson questions trackState returns (the renderer repaints them on attach).
const TRACK_STATE_EXCHANGES = 40;

function exchangeOf(r: TurnRow, rows: TurnRow[]): Exchange {
  return {
    turn: r.n,
    phase: r.phase,
    ...(r.retestOf !== undefined ? { retestOf: r.retestOf } : {}),
    question: r.question,
    ...(r.explain ? { explain: r.explain } : {}),
    ...(r.draft ? { draft: r.draft } : {}),
    ...(r.stepsSeen ? { stepsSeen: r.stepsSeen } : {}),
    ...(r.question.steps && !r.reply ? { stepsAllowed: stepsAllowed(rows, r) } : {}),
    ...(r.reply ? { reply: r.reply } : {}),
    ...(r.verdict ? { verdict: r.verdict } : {}),
    ...(r.misconception ? { misconception: r.misconception } : {}),
  };
}

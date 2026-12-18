import type { Database } from "bun:sqlite";
import {
  type AnswerParams,
  type ArtifactRef,
  type ConceptLevel,
  type DueCard,
  ENCODE_BEFORE_TEST_ALTERNATIVES,
  type Exchange,
  type FsrsState,
  FsrsState as FsrsStateSchema,
  type GraderType,
  type Item,
  type ItemBody,
  Item as ItemSchema,
  type ItemStatus,
  type LevelChange,
  type OffloadingMetrics,
  Plan,
  type PlanEntry,
  type Provenance,
  type Question,
  Question as QuestionSchema,
  type Refusal,
  type Reply,
  Reply as ReplySchema,
  type RetentionTrend,
  type ReviewCardParams,
  type ReviewCardResult,
  RowPhase as RowPhaseSchema,
  type ScaffoldLevel,
  type ScaffoldState,
  type Scene,
  type Signal,
  type SkillMap,
  type SyllabusState,
  type SyllabusStateEntry,
  type SyllabusStatus,
  type TrackState,
  type TutorTurnParams,
  type Verdict,
  Verdict as VerdictSchema,
  type WorkedExampleStep,
} from "@tuitor/schemas";
import {
  curveRetrievability,
  newCardState,
  predictedDropMs,
  retrievability,
  schedule,
} from "./fsrs";
import { gradeOfOutcome } from "./grader";
import { offloadingMetrics, retentionTrend } from "./metrics";
import {
  CARD_GRADE,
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
  overallOf,
  phaseOf,
  placementLength,
  type RunTests,
  refuseTurn,
  retestCard,
  type TurnRow,
  turnOwed,
  weakestOf,
  withGrade,
} from "./turn-rules";

// The Registrar (CONTEXT; doc 6 §1): the one module that owns all learner-memory writes
// and all academic rules. Lives in tuitord behind Dispatch. Pedagogy rules are
// preconditions here, never prompts (ADR-0005): reveal requires a prior attempt, hint
// escalation is server-side, nothing unratified ever schedules. A rule violation returns
// a structured Refusal carrying permitted alternatives — never an exception.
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

// A proposed Item, before it is persisted (the agent authors content; the Registrar gates
// and stores). Identity, status, provenance and FSRS state are owned by the Registrar.
export type ItemProposal = {
  id: string;
  graderType: GraderType;
  prompt: string;
  body: ItemBody;
  hints: Item["hints"];
  artifactRef: ArtifactRef;
  conceptLinks: string[];
  activityId: string;
  // Struggle-seeded curriculum metadata (v0.2; doc 8). Optional. Misconception refs are
  // validated against the Track's vocabulary at the propose seam, never here.
  difficultyEstimate?: Item["difficultyEstimate"];
  suggestedMisconceptions?: string[];
};

export type Mastery = {
  concept: string;
  coverage: number;
  retention: number | undefined;
  mastery: number | undefined;
};

// One Concept's decay forecast (v0.4 exit #3; decay-aware planning). Concept id + NUMBERS only — no
// label/text, so the route carries no taint seam (exactly like Mastery). Every field is about the
// Concept's SOONEST-dropping (most fragile) Item, so the card is internally coherent: `retention` is
// THAT Item's current recall, `stability` its FSRS stability, `dropInDays` days-from-now until it
// falls below the threshold (0 when already below). The most fragile card drives the Concept's risk.
// All clock-relative numbers are pinned to the forecast's nowMs.
export type ConceptDecay = {
  concept: string;
  retention: number;
  stability: number;
  dropInDays: number;
};

// One earlier Concept the agent should interleave a retrieval of while teaching a later one (Phase
// 5a; the documented fix for the retrieval-transfer ceiling — spacing + interleaving beats blocked
// practice). Concept id + NUMBERS only (no label/text), so the route carries no taint seam, exactly
// like ConceptDecay/Mastery. `due` is how many of this Concept's scheduled Items are FSRS-due right
// now (the strongest interleave candidate); `position` is its place in the ratified arc (earlier =
// lower), so the agent can weave in the EARLIER material, not the one it is currently on.
export type ConceptInterleave = {
  concept: string;
  position: number;
  due: number;
};

export type SessionRow = {
  id: string;
  opened_ms: number;
  closed_ms: number | null;
  last_activity_ms: number;
};

// One Track row on the home dashboard (v0.4; ADR-0022): its topic, how many Concepts it holds (its
// plan's, once the lesson set one), how far the levels are toward the target (undefined with no plan),
// whether the course is complete, and how many of its cards are due.
export type TrackSummary = {
  id: string;
  topic: string;
  concepts: number;
  overall: number | undefined;
  complete: boolean;
  due: number;
};

type ItemRow = {
  id: string;
  session_id: string;
  activity_id: string | null;
  episode_id: string | null;
  status: ItemStatus;
  content: string;
  fsrs: string | null;
  birth_session: string;
  tainted: number;
};

const COVERAGE_TARGET_N = 3;

// Fade thresholds (S2; expertise reversal). Scaffolding fades as the FSRS mastery estimate (coverage ×
// retention) rises: below FADED_AT the learner still needs the full worked example; in [FADED_AT,
// BARE_AT) they get faded steps (some scaffolding removed); at/above BARE_AT they get a bare problem /
// Socratic prompt. Constants, not config — one place, diffable, so the fade is the same for the screen
// and the agent's planner. A never-seen Concept (undefined mastery) floors to full-worked: cold
// material always gets the worked model first (the encode-before-test posture, in the fade vocabulary).
const FADED_AT = 0.4;
const BARE_AT = 0.75;

export class Registrar {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  // --- Track / Session lifecycle ----------------------------------------------------

  openTrack(id: string, topic: string, session: string, tainted: boolean): void {
    this.db
      .query(
        "INSERT INTO tracks (id, topic, created_ms, birth_session, tainted) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, topic, this.clock(), session, tainted ? 1 : 0);
  }

  // --- Subject tier (v0.4; ADR-0022): the durable domain that groups related Tracks --------------

  // Place a Track under a Subject in one move (the tutor's `placeTrack`): ensure the Subject exists and
  // point the Track at it, in one transaction so a Track is never assigned to a half-written Subject.
  // Refuses if the Track does not exist. The Subject id is the caller's deterministic slug, so the same
  // label always resolves to the same Subject row — which is how "rust testing" later joins the same
  // Subject "Rust" the tutor already opened. The FIRST label wins (ON CONFLICT DO NOTHING): a re-place
  // with a differently-cased/spaced label that slugs the same never silently renames the Subject, so the
  // dashboard label is stable.
  placeTrackInSubject(track: string, subject: string, label: string): Result<void> {
    if (!this.trackExists(track)) {
      return refuse("placeTrack", `track ${track} does not exist`, []);
    }
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO subjects (id, label, created_ms) VALUES (?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        )
        .run(subject, label, this.clock());
      this.db.query("UPDATE tracks SET subject_id = ? WHERE id = ?").run(subject, track);
    })();
    return ok(undefined);
  }

  // The Subject a Track belongs to, or null if it is ungrouped (a valid state — the tier never blocks).
  subjectOfTrack(track: string): string | null {
    return (
      this.db
        .query<{ subject_id: string | null }, [string]>(
          "SELECT subject_id FROM tracks WHERE id = ?",
        )
        .get(track)?.subject_id ?? null
    );
  }

  // Every Subject (id + label), newest first — what the tutor sees to place a fresh Track (reusing an
  // existing Subject by providing its label), and what the dashboard lists. No mastery rollup here.
  listSubjects(): { id: string; label: string }[] {
    return this.db
      .query<{ id: string; label: string }, []>(
        // id is the secondary key so two Subjects created at the same injected ms still order
        // deterministically — the frozen snapshot reads this, so a recorded session replays byte-stably.
        "SELECT id, label FROM subjects ORDER BY created_ms DESC, id",
      )
      .all();
  }

  // The Concepts taught in a Track's SIBLING Tracks (same Subject, excluding the Track itself), each
  // with its current mastery — the cross-Track read that lets the tutor reuse prior learning and not
  // repeat (ADR-0022). Empty when the Track is ungrouped or its Subject holds no other Track.
  siblingTrackConcepts(
    track: string,
    nowMs = this.clock(),
  ): { track: string; concept: string; label: string; mastery: number | undefined }[] {
    const subject = this.subjectOfTrack(track);
    if (!subject) return [];
    const rows = this.db
      .query<{ track_id: string; id: string; label: string }, [string, string]>(
        `SELECT c.track_id, c.id, c.label FROM concepts c
         JOIN tracks t ON t.id = c.track_id
         WHERE t.subject_id = ? AND c.track_id != ?
         ORDER BY c.rowid`,
      )
      .all(subject, track);
    return rows.map((r) => ({
      track: r.track_id,
      concept: r.id,
      label: r.label,
      mastery: this.mastery(r.id, nowMs).mastery,
    }));
  }

  // The single newest-CREATED Track across ALL Subjects — what bare `tuitor resume` / `tuitor model`
  // re-enter with no arg. A GLOBAL order (created_ms DESC, id tiebreaker), so the newest Track wins even
  // when it sits under an older Subject — picking the first Subject's first Track would hide it.
  mostRecentTrack(): string | undefined {
    return this.db
      .query<{ id: string }, []>("SELECT id FROM tracks ORDER BY created_ms DESC, id LIMIT 1")
      .get()?.id;
  }

  // The home dashboard overview (v0.4; ADR-0022): every Subject with its Tracks, plus the ungrouped
  // Tracks, each Track summarized from its skill map. A pure read the renderer paints; no taint seam
  // (it returns numbers plus the already-listable Subject/Track labels).
  subjectOverview(nowMs = this.clock()): {
    subjects: { id: string; label: string; tracks: TrackSummary[] }[];
    ungrouped: TrackSummary[];
  } {
    const tracks = this.db
      .query<{ id: string; topic: string; subject_id: string | null }, []>(
        "SELECT id, topic, subject_id FROM tracks ORDER BY created_ms DESC, id",
      )
      .all();
    const summarize = (t: { id: string; topic: string }): TrackSummary => {
      const map = this.skillMap(t.id, nowMs);
      const unplanned = this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM concepts WHERE track_id = ?")
        .get(t.id)?.n;
      return {
        id: t.id,
        topic: t.topic,
        concepts: map.concepts.length > 0 ? map.concepts.length : (unplanned ?? 0),
        overall: map.overall,
        complete: map.phase === "done",
        due: map.concepts.reduce((sum, c) => sum + c.due, 0),
      };
    };
    const subjects = this.listSubjects();
    const claimed = new Set(subjects.map((s) => s.id));
    return {
      subjects: subjects.map((s) => ({
        ...s,
        tracks: tracks.filter((t) => t.subject_id === s.id).map(summarize),
      })),
      // Every Track NOT claimed by a listed Subject — null subject_id, or a dangling one whose Subject
      // is gone — so the bucketing is total and a Track can never vanish from the home dashboard.
      ungrouped: tracks
        .filter((t) => t.subject_id === null || !claimed.has(t.subject_id))
        .map(summarize),
    };
  }

  // --- Episodic memory (v0.4b; ADR-0018) -------------------------------------------------------

  // The Items in a Track the learner recently struggled on — graded "again" (wrong) or "hard"
  // (right, but with hints) — most recent first, de-duped to the latest grade per Item. The tutor
  // reads this at a returning Track's open so it REVISITS what went wrong instead of re-teaching
  // from zero (ADR-0018: hand-rolled local retrieval over the GradeReport log the Registrar already
  // owns — no embedding egress; sqlite-vec population stays future work). Items are Track-scoped
  // through their Concepts (item_concepts -> concepts.track_id). GROUP BY item_id with MAX(recorded_ms)
  // collapses an Item's grade history to its latest report; SQLite carries that row's fsrs_grade.
  // The prompt comes off the stored Item content; an unparseable row degrades to the item id rather
  // than throwing (a returning learner's open never crashes on a corrupt record).
  recentStruggles(
    track: string,
    limit = 3,
  ): { item: string; prompt: string; grade: string; whenMs: number }[] {
    const rows = this.db
      .query<{ item_id: string; recorded_ms: number; fsrs_grade: string }, [string, number]>(
        // Rank each Item's grades newest-first and keep only its LATEST (rn = 1): an Item the learner
        // since recovered (last grade good/easy) is no longer a struggle, so filtering again/hard AFTER
        // the rank — not before — drops it instead of resurfacing it on an old miss. The rank's
        // recorded_ms DESC, gr.id DESC tiebreaker is total (the injected clock is not unique; gr.id is
        // the autoincrement insertion order), so "latest" is unambiguous and this block of the FROZEN
        // prefix stays byte-stable across reads (ADR-0011). The outer item_id ASC tiebreaker matches
        // every sibling deterministic query (listSubjects, recentItems).
        `WITH ranked AS (
           SELECT gr.item_id, gr.recorded_ms, gr.fsrs_grade,
                  ROW_NUMBER() OVER (
                    PARTITION BY gr.item_id ORDER BY gr.recorded_ms DESC, gr.id DESC
                  ) AS rn
           FROM grade_reports gr
           JOIN item_concepts ic ON ic.item_id = gr.item_id
           JOIN concepts c ON c.id = ic.concept_id
           WHERE c.track_id = ?
         )
         SELECT item_id, recorded_ms, fsrs_grade FROM ranked
         WHERE rn = 1 AND fsrs_grade IN ('again', 'hard')
         ORDER BY recorded_ms DESC, item_id ASC LIMIT ?`,
      )
      .all(track, limit);
    return rows.map((r) => ({
      item: r.item_id,
      prompt: this.promptOf(r.item_id),
      grade: r.fsrs_grade,
      whenMs: r.recorded_ms,
    }));
  }

  // The prompt text of an Item by id, read off its stored content (the Item JSON's `prompt`).
  // Degrades to the item id when the row is missing or its content does not parse — episodic
  // retrieval surfaces something useful rather than throwing on a corrupt record.
  private promptOf(item: string): string {
    const row = this.itemRow(item);
    if (!row) return item;
    try {
      return (JSON.parse(row.content) as { prompt?: string }).prompt ?? item;
    } catch {
      return item;
    }
  }

  // Opening a Session also opens its Episode (CONTEXT: a Session maps to one Episode). The
  // Episode is the durable diary moments anchor to; its id is derived from the session so the
  // 1:1 is structural. Both rows write together so a Session always has its Episode.
  openSession(id: string, track: string, tainted: boolean): void {
    const now = this.clock();
    this.db.transaction(() => {
      this.db
        .query(
          "INSERT INTO sessions (id, track_id, opened_ms, last_activity_ms, tainted) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, track, now, now, tainted ? 1 : 0);
      this.db
        .query("INSERT INTO episodes (id, session_id, birth_session, tainted) VALUES (?, ?, ?, ?)")
        .run(episodeIdOf(id), id, id, tainted ? 1 : 0);
    })();
  }

  // The Episode a Session maps to (1:1). Read from the row so a session opened before this log
  // existed returns null rather than a dangling FK.
  private episodeOf(session: string): string | null {
    return (
      this.db
        .query<{ id: string }, [string]>("SELECT id FROM episodes WHERE session_id = ?")
        .get(session)?.id ?? null
    );
  }

  // Append one Episode moment for a pedagogically meaningful Signal (doc 6 §1), returning its
  // row id so a proposed Item can anchor to it. A no-op (returns null) if the session has no
  // Episode. Carries birth-session provenance for taint (ADR-0020). Called only from inside an
  // already-open transaction (propose()/record()), so it never opens its own.
  private appendMoment(
    session: string,
    kind: string,
    item: string | null,
    tainted: boolean,
    concept: string | null = null,
  ): number | null {
    const episode = this.episodeOf(session);
    if (!episode) return null;
    return (
      this.db
        .query<
          { id: number },
          [string, string, string, string | null, number, string, number, string | null]
        >(
          `INSERT INTO episode_moments (episode_id, session_id, kind, item_id, recorded_ms, birth_session, tainted, concept_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(episode, session, kind, item, this.clock(), session, tainted ? 1 : 0, concept)?.id ??
      null
    );
  }

  // Stamp a Session's last-activity time from the injected clock. Dispatch calls this on every
  // session-bearing request so the warm/cold resume decision (ADR-0013) is measured against
  // real activity, not just open time. Bumps only forward and only an open Session — a closed
  // Session's idle clock is frozen at its close. No-op on an unknown session.
  touchSession(session: string): void {
    // Read the injected clock once: under a stepping clock, two reads would write an older
    // stamp than the guard compares against. One `now` keeps the stamp and the guard coherent.
    const now = this.clock();
    this.db
      .query(
        "UPDATE sessions SET last_activity_ms = ? WHERE id = ? AND closed_ms IS NULL AND last_activity_ms < ?",
      )
      .run(now, session, now);
  }

  // The most recent Session of a Track (by open time), or null if the Track has none. The warm/
  // cold resume decision reads this row's open/close state and last-activity time.
  latestSession(track: string): SessionRow | null {
    return this.db
      .query<SessionRow, [string]>(
        "SELECT id, opened_ms, closed_ms, last_activity_ms FROM sessions WHERE track_id = ? ORDER BY opened_ms DESC, rowid DESC LIMIT 1",
      )
      .get(track);
  }

  // The Track a Session belongs to (CONTEXT: a Session belongs to exactly one Track, or to
  // Review). Used to scope a Track resume's recap/review to that Track's Items. null for an
  // unknown session (or a Review session, which carries no Track).
  trackOfSession(session: string): string | null {
    return (
      this.db
        .query<{ track_id: string | null }, [string]>("SELECT track_id FROM sessions WHERE id = ?")
        .get(session)?.track_id ?? null
    );
  }

  trackExists(track: string): boolean {
    return (
      this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM tracks WHERE id = ?")
        .get(track)?.n === 1
    );
  }

  sessionExists(session: string): boolean {
    return (
      this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM sessions WHERE id = ?")
        .get(session)?.n === 1
    );
  }

  // The most recently authored review-eligible Items (scheduled, FSRS-backed), newest first.
  // The cold-resume recap composes from due + recent (ADR-0013): recent Items fill the recap
  // when too few are actually due, so a returning learner always gets a retrieval bookend.
  // `track` scopes to one Track (cold resume re-enters a Track, CONTEXT); omitted, it spans
  // all Tracks (the cross-Track Review session). Items are Track-scoped through their Concepts
  // (item_concepts -> concepts.track_id); an Item links ≥1 Concept, so the join is DISTINCT.
  recentItems(limit: number, track?: string): Item[] {
    if (limit <= 0) return [];
    const rows = track
      ? this.db
          .query<ItemRow, [string, number]>(
            `SELECT DISTINCT i.* FROM items i
             JOIN item_concepts ic ON ic.item_id = i.id
             JOIN concepts c ON c.id = ic.concept_id
             WHERE c.track_id = ? AND i.status = 'scheduled' AND i.fsrs IS NOT NULL
             ORDER BY i.rowid DESC LIMIT ?`,
          )
          .all(track, limit)
      : this.db
          .query<ItemRow, [number]>(
            "SELECT * FROM items WHERE status = 'scheduled' AND fsrs IS NOT NULL ORDER BY rowid DESC LIMIT ?",
          )
          .all(limit);
    return rows.map((r) => this.rowToItem(r));
  }

  // Every SCHEDULED, FSRS-backed Item for the Anki export bridge (v0.4 ecosystem bridge), plus the
  // Concept-id -> label map the CLI needs to build Anki tags. Reuses recentItems' query shape but
  // UNBOUNDED (an export is the whole schedule, not a recap window): `track` scopes to one Track
  // through item_concepts -> concepts.track_id (DISTINCT — an Item links >=1 Concept), omitted it
  // spans every Track. The export read returns Items + labels only; ALL front/back/tag derivation
  // and the skip-and-count of code_task/explain_back live in the CLI (presentation), never here.
  //
  // HONESTY NOTE (ADR-0020): this returns Item prompts/bodies and Concept LABELS — text-bearing
  // learner memory — but it is an EXPORT/DISPLAY read: the CLI consumes it to write a LOCAL file the
  // learner asked for, and it is NEVER loaded into an agent session (no session in the request), so
  // ADR-0027 memory-out propagation does not apply (mirrors subjectOverview/skillMap — no
  // restriction seam). If this were ever fed into a session, the route would need a restriction.consumed
  // over the Item ids (provenanceOf) and Concept ids (provenanceOfConcept).
  exportItems(track?: string): { items: Item[]; labels: Record<string, string> } {
    const rows = track
      ? this.db
          .query<ItemRow, [string]>(
            `SELECT DISTINCT i.* FROM items i
             JOIN item_concepts ic ON ic.item_id = i.id
             JOIN concepts c ON c.id = ic.concept_id
             WHERE c.track_id = ? AND i.status = 'scheduled' AND i.fsrs IS NOT NULL
             ORDER BY i.rowid`,
          )
          .all(track)
      : this.db
          .query<ItemRow, []>(
            "SELECT * FROM items WHERE status = 'scheduled' AND fsrs IS NOT NULL ORDER BY rowid",
          )
          .all();
    const items = rows.map((r) => this.rowToItem(r));
    const labels: Record<string, string> = {};
    for (const id of new Set(items.flatMap((i) => i.conceptLinks))) {
      const label = this.db
        .query<{ label: string }, [string]>("SELECT label FROM concepts WHERE id = ?")
        .get(id)?.label;
      if (label !== undefined) labels[id] = label;
    }
    return { items, labels };
  }

  // forget a Track and everything under it (v0.5 DATA-OWNERSHIP: own your data, local-first). A
  // destructive op must be SAFE: a non-existent Track is a structured Refusal, never a throw, so the
  // CLI prints a clean one-liner. The tracks FKs cascade ON DELETE to concepts/items/sessions/
  // grade_reports/episodes/etc., so deleting the Track row removes the rest — BUT the journal table
  // carries session_id as a plain partition key with NO FK (db.ts §journal: a session's first calls
  // are journaled before its session row exists), so its rows would survive a cascade. So FIRST
  // collect the Track's session ids and DELETE their journal rows, THEN delete the Track — in ONE
  // transaction. Ordering matters: once the Track is gone its sessions are cascaded away, so the
  // session ids must be read (and their journal rows deleted) BEFORE the DELETE FROM tracks. Returns
  // the counts removed so the CLI can report them; an already-removed Track never reaches here (the
  // existence check refuses first).
  forgetTrack(track: string): Result<{ concepts: number; items: number; sessions: number }> {
    if (!this.trackExists(track)) {
      return refuse("forgetTrack", `track ${track} does not exist`, []);
    }
    return this.db.transaction(() => {
      // Count BEFORE deleting, by the SAME key the cascade removes by, so what we report equals what
      // we delete (and equals what the dry-run preview counted via countTrack).
      const counts = this.trackCounts(track);
      const sessions = this.db
        .query<{ id: string }, [string]>("SELECT id FROM sessions WHERE track_id = ?")
        .all(track)
        .map((r) => r.id);
      // The journal has no FK on session_id, so its rows would outlive the cascade — delete them
      // explicitly, scoped to THIS Track's sessions, before the Track (and its sessions) are gone.
      for (const s of sessions) {
        this.db.query("DELETE FROM journal WHERE session_id = ?").run(s);
      }
      this.db.query("DELETE FROM tracks WHERE id = ?").run(track);
      return ok(counts);
    })();
  }

  // The exact counts a forget WOULD remove (the CLI dry-run preview), or a Refusal if the Track does
  // not exist. Counts the SAME population forgetTrack deletes — items by session scope (the cascade
  // key), not concept scope — so the preview never undercounts what `--yes` destroys.
  countTrack(track: string): Result<{ concepts: number; items: number; sessions: number }> {
    if (!this.trackExists(track)) {
      return refuse("countTrack", `track ${track} does not exist`, []);
    }
    return ok(this.trackCounts(track));
  }

  // Counts of a Track's dependents, keyed exactly as the ON DELETE cascade keys them: concepts and
  // sessions by track_id, Items by their session's track (items.session_id -> sessions.track_id) — the
  // same scope itemsOfTrack/the cascade use, so forget's report and the dry-run preview agree.
  private trackCounts(track: string): { concepts: number; items: number; sessions: number } {
    const count = (sql: string): number =>
      this.db.query<{ n: number }, [string]>(sql).get(track)?.n ?? 0;
    return {
      concepts: count("SELECT COUNT(*) AS n FROM concepts WHERE track_id = ?"),
      sessions: count("SELECT COUNT(*) AS n FROM sessions WHERE track_id = ?"),
      items: count(
        "SELECT COUNT(*) AS n FROM items i JOIN sessions s ON s.id = i.session_id WHERE s.track_id = ?",
      ),
    };
  }

  // Every Item under a Track — ALL statuses (proposed/ratified/scheduled), scoped by the SAME key the
  // cascade deletes by (items.session_id -> a session of the Track). The backup uses this (not the
  // scheduled-only exportItems query) so it is genuinely durable: a proposed/ratified Item the learner
  // would lose to `forget` is in the JSONL. Omit `track` for every Item.
  private itemsOfTrack(track?: string): Item[] {
    const rows = track
      ? this.db
          .query<ItemRow, [string]>(
            `SELECT i.* FROM items i JOIN sessions s ON s.id = i.session_id
             WHERE s.track_id = ? ORDER BY i.rowid`,
          )
          .all(track)
      : this.db.query<ItemRow, []>("SELECT * FROM items ORDER BY rowid").all();
    return rows.map((r) => this.rowToItem(r));
  }

  // The durable learner state for a JSONL backup (v0.5 DATA-OWNERSHIP: own your data). Returns the
  // raw rows the CLI serializes — every Track (id/topic/subject), its Concepts (id/label), its
  // SCHEDULED Items (reusing exportItems' item query so the export matches what FSRS actually drives),
  // and the grade_reports (item/fsrs_grade/recorded_ms) that are the review history. `track` scopes to
  // one Track, omitted it spans every Track. Kept THIN: no presentation, no derived fields — the CLI
  // tags and serializes. LOCAL-FIRST/EXPORT read, same honesty posture as exportItems/subjectOverview:
  // it returns text (topics, labels, prompts) but is NEVER loaded into an agent session (no session in
  // the request), so no restriction seam (if it ever fed a session, add a restriction.consumed over the ids).
  exportState(track?: string): {
    subjects: { id: string; label: string }[];
    tracks: { id: string; topic: string; subject: string | null }[];
    concepts: { id: string; track: string; label: string }[];
    items: Item[];
    grades: { item: string; fsrsGrade: string; recordedMs: number }[];
    exchanges: (Exchange & { track: string })[];
  } {
    // The Subjects the exported Tracks belong to (id + label), so a Track's subject_id reference
    // resolves and the Subject label survives the backup. Scoped to the exported Track when given.
    const subjects = track
      ? this.db
          .query<{ id: string; label: string }, [string]>(
            `SELECT su.id, su.label FROM subjects su
             JOIN tracks t ON t.subject_id = su.id WHERE t.id = ?`,
          )
          .all(track)
      : this.db
          .query<{ id: string; label: string }, []>(
            "SELECT id, label FROM subjects ORDER BY created_ms, id",
          )
          .all();
    const tracks = track
      ? this.db
          .query<{ id: string; topic: string; subject_id: string | null }, [string]>(
            "SELECT id, topic, subject_id FROM tracks WHERE id = ?",
          )
          .all(track)
      : this.db
          .query<{ id: string; topic: string; subject_id: string | null }, []>(
            "SELECT id, topic, subject_id FROM tracks ORDER BY created_ms, id",
          )
          .all();
    const concepts = track
      ? this.db
          .query<{ id: string; track_id: string; label: string }, [string]>(
            "SELECT id, track_id, label FROM concepts WHERE track_id = ? ORDER BY rowid",
          )
          .all(track)
      : this.db
          .query<{ id: string; track_id: string; label: string }, []>(
            "SELECT id, track_id, label FROM concepts ORDER BY rowid",
          )
          .all();
    // ALL Items under the Track (every status), so the backup is durable — not the scheduled-only
    // exportItems set (that would silently drop proposed/ratified Items `forget` then deletes).
    const items = this.itemsOfTrack(track);
    // Grades scoped the SAME way as the items (by the Item's session->Track), so every exported grade
    // references an exported Item — no dangling grade refs in the backup.
    const grades = track
      ? this.db
          .query<{ item_id: string; fsrs_grade: string; recorded_ms: number }, [string]>(
            `SELECT gr.item_id, gr.fsrs_grade, gr.recorded_ms FROM grade_reports gr
             JOIN items i ON i.id = gr.item_id
             JOIN sessions s ON s.id = i.session_id
             WHERE s.track_id = ? ORDER BY gr.id`,
          )
          .all(track)
      : this.db
          .query<{ item_id: string; fsrs_grade: string; recorded_ms: number }, []>(
            "SELECT item_id, fsrs_grade, recorded_ms FROM grade_reports ORDER BY id",
          )
          .all();
    return {
      subjects: subjects.map((s) => ({ id: s.id, label: s.label })),
      tracks: tracks.map((t) => ({ id: t.id, topic: t.topic, subject: t.subject_id })),
      concepts: concepts.map((c) => ({ id: c.id, track: c.track_id, label: c.label })),
      items,
      grades: grades.map((g) => ({
        item: g.item_id,
        fsrsGrade: g.fsrs_grade,
        recordedMs: g.recorded_ms,
      })),
      exchanges: tracks.flatMap((t) =>
        this.turnRows(t.id).map((r) => ({ track: t.id, ...exchangeOf(r) })),
      ),
    };
  }

  // Session Restricted flag — sticky, owned here like all session state. Dispatch flips it
  // (via restrictSession or memory-out propagation, through the Trust module) and journals the
  // cause; the Registrar only stores the bit. Removal can't un-restrict (the context already
  // absorbed the untrusted source), so this only ever sets, never clears. The DB column is still
  // named `tainted` — the persisted shape is unchanged, only the vocabulary moved (ADR-0027).
  sessionRestricted(session: string): boolean {
    const row = this.db
      .query<{ tainted: number }, [string]>("SELECT tainted FROM sessions WHERE id = ?")
      .get(session);
    return row?.tainted === 1;
  }

  // Set the sticky Restricted flag, and (only on the FIRST restriction, and only when an ingest
  // supplied one) record the outside-source path so the review-to-unlock pane can later offer
  // "approve & always trust this source" (ADR-0027 slice 4). The path is written only if the column
  // is still NULL — restriction is sticky, so the FIRST cause's path is the one the pane vouches for;
  // a later memory_out re-restriction (no path) never clobbers it.
  restrictSession(session: string, sourcePath?: string): void {
    this.db.query("UPDATE sessions SET tainted = 1 WHERE id = ?").run(session);
    if (sourcePath !== undefined) {
      this.db
        .query(
          "UPDATE sessions SET restriction_source_path = ? WHERE id = ? AND restriction_source_path IS NULL",
        )
        .run(sourcePath, session);
    }
  }

  // The outside-source path that Restricted this session, if an ingest supplied one (ADR-0027 slice
  // 4). The mount route reads it to thread into the review_component pane so "approve & always trust
  // this source" persists the right path. NULL for a paste/memory_out restriction (no single path).
  restrictionSourcePath(session: string): string | null {
    const row = this.db
      .query<{ restriction_source_path: string | null }, [string]>(
        "SELECT restriction_source_path FROM sessions WHERE id = ?",
      )
      .get(session);
    return row?.restriction_source_path ?? null;
  }

  // Session end closes every open Activity (flushing the ratify card for each) and stamps
  // the session closed. No open Activity may survive a session end (invariant 4).
  closeSession(session: string): void {
    this.db.transaction(() => {
      const open = this.db
        .query<{ id: string }, [string]>(
          "SELECT id FROM activities WHERE session_id = ? AND closed_ms IS NULL",
        )
        .all(session);
      for (const a of open) this.closeActivityTx(a.id);
      this.db.query("UPDATE sessions SET closed_ms = ? WHERE id = ?").run(this.clock(), session);
    })();
  }

  // --- Activity lifecycle (plans/11 §3) ---------------------------------------------

  // Opening a new Activity auto-closes the previous open one in the session (no orphans). The
  // Activity belongs to the session's Episode (CONTEXT) — defaulted here so Items proposed in it
  // anchor to a real Episode without the caller having to thread an episode id. A re-open of the
  // activity that is already open is an idempotent no-op (a model that re-issues openActivity is
  // steered, not trapped — never a raw UNIQUE-constraint exception leaking back as "internal
  // error"); a collision with an already-used id is a clean Refusal naming the alternative.
  openActivity(id: string, session: string, kind: string, episode?: string): Result<void> {
    const existing = this.db
      .query<{ session_id: string; closed_ms: number | null }, [string]>(
        "SELECT session_id, closed_ms FROM activities WHERE id = ?",
      )
      .get(id);
    if (existing) {
      if (existing.session_id === session && existing.closed_ms === null) return ok(undefined);
      return refuse(
        "openActivity",
        `activity id ${id} is already in use; open a new activity with a fresh id, or mount into / close the current one`,
        [{ method: "openActivity", description: "open with a new, unused activity id" }],
      );
    }
    this.db.transaction(() => {
      const prev = this.db
        .query<{ id: string }, [string]>(
          "SELECT id FROM activities WHERE session_id = ? AND closed_ms IS NULL",
        )
        .all(session);
      for (const a of prev) this.closeActivityTx(a.id);
      this.db
        .query(
          "INSERT INTO activities (id, session_id, episode_id, kind, opened_ms) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, session, episode ?? this.episodeOf(session), kind, this.clock());
    })();
    return ok(undefined);
  }

  closeActivity(id: string): void {
    this.db.transaction(() => this.closeActivityTx(id))();
  }

  private closeActivityTx(id: string): void {
    this.db.query("UPDATE activities SET closed_ms = ? WHERE id = ?").run(this.clock(), id);
  }

  // Proposed Items still awaiting their keep/edit/drop verdict, surfaced by the ratify
  // card at Activity close (doc 6 §1). Returned as full Items so the card can show them.
  pendingProposals(activityId: string): Item[] {
    return this.db
      .query<ItemRow, [string]>("SELECT * FROM items WHERE activity_id = ? AND status = 'proposed'")
      .all(activityId)
      .map((r) => this.rowToItem(r));
  }

  // --- Concept graph (plans/11 §1) --------------------------------------------------

  // The agent proposes; the Registrar is the only writer. Edges are prerequisite
  // relations; the graph is a DAG — a cycle-creating write is Refused mechanically.
  upsertConcept(
    id: string,
    label: string,
    track: string,
    prereqs: string[],
    session: string,
    tainted: boolean,
  ): Result<void> {
    for (const p of prereqs) {
      if (this.reaches(p, id, track)) {
        return refuse(
          "upsertConcept",
          `prerequisite ${p} already depends on ${id}; edge would create a cycle`,
          [{ method: "upsertConcept", description: "remove the cycle-creating prerequisite" }],
        );
      }
    }
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO concepts (id, track_id, label, birth_session, tainted)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET label = excluded.label`,
        )
        // Born tainted if asked OR the session is tainted, so a Concept authored from ingested
        // material re-taints whoever loads it later (ADR-0020), like the propose/moment writes.
        .run(id, track, label, session, tainted || this.sessionRestricted(session) ? 1 : 0);
      this.db.query("DELETE FROM concept_edges WHERE concept_id = ?").run(id);
      for (const p of prereqs) {
        this.db.query("INSERT INTO concept_edges (concept_id, prereq_id) VALUES (?, ?)").run(id, p);
      }
    })();
    return ok(undefined);
  }

  // Does `from` reach `to` by following prerequisite edges (from -> its prereqs)? Used to
  // detect cycles before adding `id -> prereq`. Track-scoped graph (concepts are
  // Track-scoped in v0.x).
  private reaches(from: string, to: string, track: string): boolean {
    if (from === to) return true;
    const edges = this.db
      .query<{ concept_id: string; prereq_id: string }, [string]>(
        `SELECT e.concept_id, e.prereq_id FROM concept_edges e
         JOIN concepts c ON c.id = e.concept_id WHERE c.track_id = ?`,
      )
      .all(track);
    const adj = new Map<string, string[]>();
    for (const e of edges) {
      const list = adj.get(e.concept_id) ?? [];
      list.push(e.prereq_id);
      adj.set(e.concept_id, list);
    }
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const node = stack.pop();
      if (node === undefined || seen.has(node)) continue;
      seen.add(node);
      if (node === to) return true;
      for (const next of adj.get(node) ?? []) stack.push(next);
    }
    return false;
  }

  // --- Item lifecycle: propose -> ratify -> schedule (doc 6 §1) ----------------------

  // The agent authors content; the Registrar assigns identity, status, provenance. Every Item
  // anchors to exactly one Episode moment (CONTEXT): proposing one appends an `item_proposed`
  // moment to the session's Episode and stores its id as the Item's episodeAnchor, so reviews
  // can later say "remember when…". The Item row carries the Episode id; the moment is the
  // fine-grained anchor.
  propose(proposal: ItemProposal, session: string, tainted: boolean): Result<Item> {
    const activity = this.db
      .query<{ episode_id: string | null }, [string]>(
        "SELECT episode_id FROM activities WHERE id = ?",
      )
      .get(proposal.activityId);
    if (!activity) {
      return refuse("propose", `no such activity ${proposal.activityId}`);
    }
    // The Item's Episode is the Activity's (which is the session's Episode), so the anchor is a
    // real Episode the moment lives in.
    const episode = activity.episode_id ?? this.episodeOf(session);
    // Born tainted if the AUTHOR asked OR the session is already tainted (e.g. ingested material), so
    // the Item re-taints whoever loads it later (ADR-0020 memory-out) — through BOTH provenance paths:
    // the row's tainted column (provenanceOf-by-id, e.g. recentStruggles) and the content's embedded
    // provenance (provenanceOfItems, e.g. itemState/dueReviews). Without the session OR an Item
    // authored from ingested untrusted material would be born "clean" and never propagate its taint.
    const born = tainted || this.sessionRestricted(session);
    return this.db.transaction(() => {
      // Insert with a provisional episodeAnchor (the Episode id), then re-stamp the stored
      // content with the moment id once the moment exists — the moment's item_id FK needs the
      // Item row to exist first.
      const provisional: Item = ItemSchema.parse({
        version: 1,
        id: proposal.id,
        graderType: proposal.graderType,
        status: "proposed",
        prompt: proposal.prompt,
        body: proposal.body,
        hints: proposal.hints,
        artifactRef: proposal.artifactRef,
        conceptLinks: proposal.conceptLinks,
        episodeAnchor: episode ?? proposal.activityId,
        provenance: { sessionId: session, tainted: born },
        // Struggle-seeded curriculum metadata rides onto the stored Item (v0.2; doc 8). Pure
        // metadata — it never reaches the FSRS init in schedule(). Misconception refs were
        // validated against the Track vocabulary at the Dispatch propose seam.
        difficultyEstimate: proposal.difficultyEstimate,
        suggestedMisconceptions: proposal.suggestedMisconceptions,
      });
      this.db
        .query(
          `INSERT INTO items (id, session_id, activity_id, episode_id, status, content, fsrs, birth_session, tainted)
           VALUES (?, ?, ?, ?, 'proposed', ?, NULL, ?, ?)`,
        )
        .run(
          provisional.id,
          session,
          proposal.activityId,
          episode,
          JSON.stringify(provisional),
          session,
          born ? 1 : 0, // same provenance as the content's embedded tainted flag (see `born` above)
        );
      for (const c of provisional.conceptLinks) {
        this.db
          .query("INSERT OR IGNORE INTO item_concepts (item_id, concept_id) VALUES (?, ?)")
          .run(provisional.id, c);
      }
      const moment = this.appendMoment(
        session,
        "item_proposed",
        provisional.id,
        tainted || this.sessionRestricted(session),
      );
      const anchored: Item =
        moment !== null ? { ...provisional, episodeAnchor: `moment:${moment}` } : provisional;
      if (moment !== null) {
        this.db
          .query("UPDATE items SET content = ? WHERE id = ?")
          .run(JSON.stringify(anchored), anchored.id);
      }
      return ok(anchored);
    })();
  }

  // The learner's verdict at the ratify card. keep/edit -> ratified (schedulable);
  // drop -> stays a proposal forever (it simply never schedules). An `edited` verdict must
  // carry the full edited Item — without it the stored body would be silently ratified stale,
  // which is the bug this guards (finding). Refuse loudly rather than keep the pre-edit body.
  ratify(
    item: string,
    verdict: "kept" | "edited" | "dropped",
    edited?: Item,
    session?: string,
  ): Result<Item> {
    const row = this.itemRow(item);
    if (!row) return refuse("ratify", `no such item ${item}`);
    if (verdict === "dropped") {
      // A dropped proposal remains proposed and never schedules; nothing else to do.
      return ok(this.rowToItem(row));
    }
    if (verdict === "edited" && !edited) {
      return refuse(
        "ratify",
        `an edited verdict on ${item} requires the full edited Item; none was supplied`,
        [{ method: "ratify", description: "supply the edited Item, or keep the proposal as-is" }],
      );
    }
    const stored = this.rowToItem(row);
    const next: Item = edited
      ? ItemSchema.parse({ ...edited, id: item, status: "ratified" })
      : { ...stored, status: "ratified" };
    return this.db.transaction(() => {
      this.db
        .query("UPDATE items SET status = 'ratified', content = ? WHERE id = ?")
        .run(JSON.stringify(next), item);
      // An edit applied through the direct ratify route lands its Episode moment here, in the same
      // transaction (plans/10: no Item schedules without an item_ratified(kept|edited) in its
      // history). The kept/dropped path appends its moment in record()'s item_ratified case and
      // calls ratify WITHOUT a session, so it never double-appends. An edited record carried in via
      // the edit may carry a tainted-origin body; the moment inherits the session's taint.
      if (verdict === "edited" && session) {
        this.appendMoment(session, "item_edited", item, this.sessionRestricted(session));
      }
      return ok(next);
    })();
  }

  // Enter the review schedule. Invariant (enforced in the same transaction boundary as
  // the FSRS queue it gates): only a ratified Item may schedule — nothing unratified ever
  // schedules.
  schedule(item: string): Result<Item> {
    const row = this.itemRow(item);
    if (!row) return refuse("schedule", `no such item ${item}`);
    if (row.status === "proposed") {
      return refuse("schedule", `item ${item} is unratified; nothing unratified ever schedules`, [
        { method: "ratify", description: "ratify the item (keep/edit) before scheduling" },
      ]);
    }
    if (row.status === "scheduled") return ok(this.rowToItem(row));
    const fsrs = newCardState(this.clock());
    const next: Item = { ...this.rowToItem(row), status: "scheduled", fsrs };
    this.db
      .query("UPDATE items SET status = 'scheduled', content = ?, fsrs = ? WHERE id = ?")
      .run(JSON.stringify(next), JSON.stringify(fsrs), item);
    return ok(next);
  }

  // --- Gates (ADR-0005): server-side rule state ------------------------------------

  // mayReveal: an answer may be revealed only after a prior attempt on that Item. The
  // attempt fact is read from the server-side record, never from the caller's claim.
  mayReveal(item: string): Result<true> {
    const attempted = this.db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM item_attempts WHERE item_id = ?")
      .get(item);
    if (!attempted || attempted.n === 0) {
      // The permitted alternative must be honest: offer the next hint only if one exists.
      // Once the ladder is exhausted (peek > 3, nextHintLevel would itself refuse), the only
      // honest action is to attempt the Item — so drop the hint alternative rather than
      // advertise a nonexistent level 4.
      const nextLevel = this.peekHintLevel(item);
      const permitted: Refusal["permitted"] =
        nextLevel <= 3
          ? [{ method: "hint", description: `hint level ${nextLevel} available` }]
          : [];
      return refuse("reveal", `no attempt on ${item}; reveal requires a prior attempt`, permitted);
    }
    return ok(true);
  }

  // mayAdvanceGate: a Scene gate step may be advanced past only after a prior attempt on the
  // linked Item — predict-then-reveal built into the protocol, mirroring mayReveal (ADR-0005
  // extended to Scenes). The attempt fact is read from the server-side record, never the
  // caller's claim. A gate may reference a PROPOSED Item: ratification gates *scheduling*, never
  // attempts (plans/09), so this checks only the attempt, never the Item's status — a fresh
  // proposal whose attempt landed unlocks the gate without ever being ratified. The permitted
  // alternative is honest: attempt the Item, plus the next hint only while the ladder has one
  // left (same composition as mayReveal).
  mayAdvanceGate(item: string): Result<true> {
    const attempted = this.db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM item_attempts WHERE item_id = ?")
      .get(item);
    if (!attempted || attempted.n === 0) {
      const nextLevel = this.peekHintLevel(item);
      const permitted: Refusal["permitted"] = [
        { method: "attempt", description: `attempt ${item} before advancing past the gate` },
        ...(nextLevel <= 3
          ? [{ method: "hint", description: `hint level ${nextLevel} available` }]
          : []),
      ];
      return refuse(
        "advanceGate",
        `no attempt on ${item}; advancing past the gate requires a prior attempt`,
        permitted,
      );
    }
    return ok(true);
  }

  // nextHintLevel: hints escalate in order; the level is derived from server-side state,
  // not requested by the caller. Refuses past level 3.
  nextHintLevel(item: string): Result<number> {
    const level = this.peekHintLevel(item);
    if (level > 3) {
      return refuse("hint", `all hints (1-3) for ${item} already delivered`, [
        { method: "reveal", description: "the full hint ladder is exhausted" },
      ]);
    }
    this.db
      .query(
        `INSERT INTO hint_state (item_id, max_level) VALUES (?, ?)
         ON CONFLICT(item_id) DO UPDATE SET max_level = ?`,
      )
      .run(item, level, level);
    return ok(level);
  }

  private peekHintLevel(item: string): number {
    const row = this.db
      .query<{ max_level: number }, [string]>("SELECT max_level FROM hint_state WHERE item_id = ?")
      .get(item);
    return (row?.max_level ?? 0) + 1;
  }

  // The Concept ids an Item links (item_concepts). An Item links ≥1 Concept once proposed; an
  // un-proposed Item (a mechanics-test mount whose `props.item` was never proposed) links none, so
  // this returns []. The encode-before-test gate reads this to find the Concept(s) a quiz mount is
  // "against" — a mount that names no resolvable Concept is, by construction, not "the first quiz
  // against a Concept" (audit §2c) and is left ungated.
  conceptsOfItem(item: string): string[] {
    return this.db
      .query<{ concept_id: string }, [string]>(
        "SELECT concept_id FROM item_concepts WHERE item_id = ?",
      )
      .all(item)
      .map((r) => r.concept_id);
  }

  // --- Encode-before-test gate (audit P0-1; pre-v1 audit §2c; ADR-0005) ----------------------------

  // recordEncoding: log that the learner ENCODED a Concept this session — a scene mount, a worked-
  // example presentation, or a flashcard front shown (the Dispatch mount route calls this after a
  // successful encoding-artifact mount). Stored as an Episode `encoding` moment carrying the Concept,
  // so mayMountInteractive can later read "has this Concept been encoded this Episode". Opens its own
  // transaction (unlike the other appendMoment callers, which are already inside one). A session with
  // no Episode is a no-op (appendMoment returns null). The moment inherits the session's taint, like
  // every other text-bearing Episode write (ADR-0020). A concept-less encoding (the agent declared
  // none and the artifact carried no resolvable Item) still logs a moment so an Episode-wide encoding
  // is visible, but it cannot satisfy a Concept-scoped gate.
  recordEncoding(session: string, concept: string | null): void {
    this.db.transaction(() => {
      this.appendMoment(session, "encoding", null, this.sessionRestricted(session), concept);
    })();
  }

  // mayMountInteractive: the first interactive quiz mounted against a Concept with NO prior encoding
  // moment this session is premature retrieval, not retrieval practice (audit §2c) — refused, the way
  // mayReveal refuses a reveal with no prior attempt (server-side state, immutable to a caller's
  // claim). `concepts` are the Concept(s) the quiz is against (resolved from its Item's links). The
  // gate passes when ANY of them already has an `encoding` moment in this session's Episode — encoding
  // one Concept of a multi-Concept Item is enough to make a quiz on it retrieval practice. An empty
  // `concepts` (a quiz naming no resolvable Concept) is NOT "a quiz against a Concept", so it is left
  // ungated (ok) — the Concept-less Canvas-mechanics mounts are outside this gate by construction. The
  // legitimate coupled-pretest (a prequestion authored with its answer-bearing instruction + feedback
  // as one unit) is the agent's to declare at the mount; it never reaches this gate (handled upstream).
  // The gate targets COLD never-seen Concepts only (audit §2c). A Concept the learner already has
  // FSRS-derived mastery on was encoded in a PRIOR session — a retrieval-first quiz on it is the
  // prompt-endorsed warm/decay path (strengthen what decays), not premature retrieval — so a Concept
  // with defined `mastery()` is treated as already-encoded and clears the gate without a this-session
  // encoding moment. The session-scoped encoding check remains the path for cold, never-seen Concepts.
  mayMountInteractive(session: string, concepts: string[]): Result<true> {
    if (concepts.length === 0) return ok(true);
    if (concepts.some((c) => this.mastery(c).mastery !== undefined)) return ok(true);
    const episode = this.episodeOf(session);
    if (!episode) return ok(true);
    const placeholders = concepts.map(() => "?").join(", ");
    const encoded = this.db
      .query<{ n: number }, string[]>(
        `SELECT COUNT(*) AS n FROM episode_moments
         WHERE episode_id = ? AND kind = 'encoding' AND concept_id IN (${placeholders})`,
      )
      .get(episode, ...concepts);
    if (!encoded || encoded.n === 0) {
      // The reason names the CONCRETE next move, not just the rule (live-dogfood: refusal ergonomics —
      // an agent hit this repeatedly because "encode it first" never said what artifact counts). What
      // counts is exactly what the mount route's encoding record accepts: a scene of any kind, or the
      // flashcard / worked-example / editor prefabs (dispatch's ENCODING_PREFABS — a sync test walks
      // that set against this string so the list can never silently drift). The escape hatch names its
      // literal mount param, `coupledPretest: true`, so the agent can act without a docs round-trip.
      return refuse(
        "mount",
        `no encoding this session for ${concepts.join(", ")}; a first interactive quiz on a never-encoded Concept is premature retrieval — FIRST mount an artifact that encodes it (a scene of any kind, or a flashcard / worked-example / editor prefab) with concept set to one of them (e.g. "${concepts[0]}"), then re-mount this quiz; OR, if the quiz is authored as one coupled-pretest unit (question + answer-bearing instruction + corrective feedback together), re-mount it with coupledPretest: true`,
        ENCODE_BEFORE_TEST_ALTERNATIVES,
      );
    }
    return ok(true);
  }

  // --- Engagement law (S2; ADR-0005 extended) -------------------------------------------------------
  // A WATCHED reveal is the weakest teaching mode (Hundhausen): a scene that simply uncovers the answer
  // the learner should have PREDICTED first teaches little. So predict-then-reveal is a PRECONDITION of
  // mounting a teaching scene, not a prompt habit: a step the agent marked `reveal:true` (the
  // consequential uncovering) must be GUARDED by a prediction gate the learner has to attempt before
  // they can reach it. The rule, structurally: for each `reveal` step at index r, SOME step at index
  // STRICTLY LESS than r must carry a `gate` (the prediction). The strict-less is load-bearing and
  // matches what advanceStep can actually enforce: advanceStep checks gates with `from <= g < to`, so
  // a gate at index g only fires when the learner crosses OUT of g — landing ON the reveal step r
  // (advanceStep to=r) only enforces gates at indices < r. A gate co-located on the reveal step itself
  // is NEVER enforced (it would only fire on a later advance past r), so it does NOT count — accepting
  // it at mount would green-light a watched reveal the protocol cannot gate. A reveal step with no gate
  // on any EARLIER step is an un-predicted reveal — refused, naming the fix (add a gate step before the
  // reveal). Pure structural check (no DB): a property of the authored scene, like the patch-tree
  // integrity check. Display scenes (no steps, or steps with no `reveal`) are untouched — this only
  // bites a scene that declares a consequential reveal, exactly the lesson shape the engagement law governs.
  mayMountTeachingScene(scene: Scene): Result<true> {
    const steps = scene.steps ?? [];
    let gateSeen = false;
    for (const step of steps) {
      // Check the reveal against gates on STRICTLY EARLIER steps BEFORE folding this step's own gate:
      // a gate co-located on the reveal step is not enforceable by advanceStep, so it must not count.
      if (step.reveal && !gateSeen) {
        return refuse(
          "mount",
          `step "${step.name}" is a reveal but no prediction gate precedes it; a watched reveal is the weakest teaching mode — gate the reveal behind a prediction (add a step with a gate Item the learner must attempt) before uncovering the answer`,
          [
            {
              method: "mount",
              description:
                "add a gate step (gate.item) before the reveal step so predict-then-reveal is enforced",
            },
          ],
        );
      }
      if (step.gate) gateSeen = true;
    }
    return ok(true);
  }

  // A worked-example with NO steps is pedagogically void: the renderer walks an ordered step sequence, so
  // zero steps renders as an instant terminal stub (nothing studied, an immediate "done"). The owning rule
  // lives here as a precondition — not an incidental Zod message — so the refusal is a first-class,
  // teachable Refusal the agent can act on (the mayMountTeachingScene/mayMountInteractive posture). Pure
  // structural check (no DB): a property of the authored prefab, like the watched-reveal check above. A
  // healthy worked-example (≥1 step) is untouched.
  mayMountWorkedExample(steps: WorkedExampleStep[]): Result<true> {
    if (steps.length === 0) {
      return refuse(
        "mount",
        "a worked-example with no steps is pedagogically void — it renders as an instant 'done' stub with nothing to study; author at least one step (an orient/anchor step, then the predicted steps)",
        [
          {
            method: "mount",
            description: "add steps[] (≥1): an anchor step, then predict-gated steps",
          },
        ],
      );
    }
    return ok(true);
  }

  // --- Syllabus (plans/11 §1; CONTEXT) ----------------------------------------------

  // The agent proposes the plan; the Registrar stores it. A re-propose is a revision (the
  // schema carries reordered/removed, so revision is expected): it upserts per concept so the
  // learner's prior consent (ratified) and per-concept progress (status) survive — only the
  // position moves to the proposed order. "Where you are in a Track is the first entry that
  // isn't done" (CONTEXT) must not be wiped by a routine re-propose. Concepts dropped from the
  // proposal are removed; concepts still present keep their status/ratified bits.
  proposeSyllabus(track: string, concepts: string[], session: string, tainted: boolean): void {
    this.db.transaction(() => {
      const keep = new Set(concepts);
      const existing = this.db
        .query<{ concept_id: string }, [string]>(
          "SELECT concept_id FROM syllabus_entries WHERE track_id = ?",
        )
        .all(track)
        .map((r) => r.concept_id);
      for (const c of existing) {
        if (!keep.has(c)) {
          this.db
            .query("DELETE FROM syllabus_entries WHERE track_id = ? AND concept_id = ?")
            .run(track, c);
        }
      }
      concepts.forEach((c, i) => {
        this.db
          .query(
            `INSERT INTO syllabus_entries (track_id, concept_id, position, status, ratified, birth_session, tainted)
             VALUES (?, ?, ?, 'untouched', 0, ?, ?)
             ON CONFLICT(track_id, concept_id) DO UPDATE SET position = excluded.position`,
          )
          // Tainted if asked OR the session is tainted (ingested material), so the Syllabus entry
          // re-taints a later reader (ADR-0020), consistent with the Item/Concept writes.
          .run(track, c, i, session, tainted || this.sessionRestricted(session) ? 1 : 0);
      });
    })();
  }

  // The learner's consent point (plans/11 §1): approve membership + order. Only ratified
  // entries count as the plan.
  ratifySyllabus(track: string, approved: string[]): void {
    this.db.transaction(() => {
      this.db.query("UPDATE syllabus_entries SET ratified = 0 WHERE track_id = ?").run(track);
      approved.forEach((c, i) => {
        this.db
          .query(
            "UPDATE syllabus_entries SET ratified = 1, position = ? WHERE track_id = ? AND concept_id = ?",
          )
          .run(i, track, c);
      });
    })();
  }

  // Mint-before-done (ADR-0005; the prompt's CHECKPOINT rung, held by the protocol): a Concept may
  // reach its terminal `done` only after the learner has ATTEMPTED at least one Item linked to it —
  // "what the learner never attempted, the memory never keeps". The rule used to live only in the
  // prompt; a model that skipped the checkpoint could mark a Concept done on exposition alone and the
  // lesson would sail past it with nothing scheduled, nothing mastered, nothing for review to ever
  // bring back. The attempt fact is read from item_attempts — the SAME server-side record mayReveal/
  // mayAdvanceGate read — which is where EVERY attempt Signal lands (graded deterministic/judged and
  // self-graded flashcards all go through recordAttempt; a learner-initiated reveal already requires
  // a prior attempt via mayReveal, so it is covered by construction). Never the caller's claim.
  // Item STATUS is deliberately ignored: ratification gates scheduling, never attempts (plans/09), so
  // an attempted still-proposed Item honestly satisfies the checkpoint.
  // Only the `done` transition is gated — untouched/in_progress always pass (regressing is free) —
  // and the schema has no skipped status, so the learner-initiated skip that keeps the learner from
  // being trapped is the one the steer names: re-ratify the plan WITHOUT the Concept (ratifySyllabus
  // is the learner's consent point; dropping an entry moves the cursor past it).
  progressSyllabus(track: string, concept: string, status: string): Result<void> {
    if (status === "done") {
      const attempts =
        this.db
          .query<{ n: number }, [string]>(
            `SELECT COUNT(*) AS n FROM item_attempts a
             JOIN item_concepts ic ON ic.item_id = a.item_id
             WHERE ic.concept_id = ?`,
          )
          .get(concept)?.n ?? 0;
      if (attempts === 0) {
        // The steer must be honest about the state: with no linked Item at all, "mount one of its
        // Items" is an empty instruction — steer to propose first (the CHECKPOINT rung mints the
        // Item as it teaches), otherwise steer to mount an existing linked Item.
        const linked =
          this.db
            .query<{ n: number }, [string]>(
              "SELECT COUNT(*) AS n FROM item_concepts WHERE concept_id = ?",
            )
            .get(concept)?.n ?? 0;
        const permitted: Refusal["permitted"] = [
          linked === 0
            ? {
                method: "propose",
                description: `no Item links ${concept} yet — propose a retrieval Item (quiz / flashcard / editor / predict gate) linked to it, mount it, and let the learner attempt`,
              }
            : {
                method: "mount",
                description: `mount one of ${concept}'s linked Items (a quiz, flashcard, or editor, or a scene predict gate) and let the learner attempt it`,
              },
          {
            method: "progressSyllabus",
            description: `keep ${concept} in_progress while the retrieval lands`,
          },
          {
            method: "ratifySyllabus",
            // Honest about what the server can verify (review finding): ratify is agent-callable,
            // so this must not CLAIM learner initiation — but the ratify card itself renders to the
            // learner (keep/edit/drop is their ceremony), which is what keeps the drop visible and
            // the learner untrapped, not any assertion here.
            description: `restructure the plan without ${concept} (drops it from the arc; the ratify card puts that choice in front of the learner) — use when the learner wants to move on, never to dodge the retrieval`,
          },
        ];
        return refuse(
          "progressSyllabus",
          `concept ${concept} has no attempted retrieval; a Concept reaches done only after the learner attempts at least one linked Item — never on exposition alone`,
          permitted,
        );
      }
    }
    this.db
      .query("UPDATE syllabus_entries SET status = ? WHERE track_id = ? AND concept_id = ?")
      .run(status, track, concept);
    return ok(undefined);
  }

  // The authoritative plan + cursor the agent reads each turn so multi-lesson teaching survives a
  // context fold and never re-bootstraps (S2 keep-teaching). H1's tool-history carries what the agent
  // DID; this carries the durable arc the daemon OWNS — ordered by position, each entry's Concept LABEL
  // joined in (so the agent and the OverviewMap show real names, not opaque ids). `current` is the
  // CONTEXT rule "where you are is the first entry that isn't done", resolved over the RATIFIED arc only
  // (an un-ratified proposal is not yet the committed plan); null when the arc is empty or fully done —
  // the curriculum is complete, so the agent stops or proposes more. The Concept labels are text-bearing
  // learner memory, so the route over this propagates restriction by Concept id (ADR-0027).
  syllabusState(track: string): SyllabusState {
    const rows = this.db
      .query<
        { concept_id: string; label: string; position: number; status: string; ratified: number },
        [string]
      >(
        `SELECT s.concept_id, c.label, s.position, s.status, s.ratified
         FROM syllabus_entries s JOIN concepts c ON c.id = s.concept_id
         WHERE s.track_id = ?
         ORDER BY s.position, s.concept_id`,
      )
      .all(track);
    const entries: SyllabusStateEntry[] = rows.map((r) => ({
      concept: r.concept_id,
      label: r.label,
      position: r.position,
      status: r.status as SyllabusStatus,
      ratified: r.ratified === 1,
    }));
    const ratified = entries.filter((e) => e.ratified);
    const current = ratified.find((e) => e.status !== "done")?.concept ?? null;
    const done = ratified.filter((e) => e.status === "done").length;
    return {
      track: track as SyllabusState["track"],
      entries,
      current,
      done,
      total: ratified.length,
    };
  }

  // The scaffolding level for a Concept, derived from its FSRS mastery (S2 fade; expertise reversal).
  // Server-side state, not a per-prompt choice: the SAME mastery() the screen and planner read drives
  // the level through fixed thresholds, so "full-worked → faded → bare" is a property of what the
  // learner has actually mastered. Undefined mastery (never-seen Concept) floors to full-worked — cold
  // material always gets the worked model first. The numbers ride the result so the agent cites the
  // real mastery, not vibes (mirroring decayForecast). No text/label, so no taint seam (like mastery).
  scaffold(concept: string, nowMs = this.clock()): ScaffoldState {
    const mastery = this.mastery(concept, nowMs).mastery;
    return { concept, level: scaffoldLevel(mastery), mastery };
  }

  // --- Misconception vocabulary (plans/11 §5) ---------------------------------------

  // Does a misconception tag exist in a Track's controlled vocabulary (plans/11 §5)? The propose
  // seam validates struggle-seeded `suggestedMisconceptions` against this so a free-form string is
  // refused with the mint alternative — tags reference existing vocabulary or are minted, never
  // invented inline.
  misconceptionExists(track: string, label: string): boolean {
    return (
      this.db
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM misconceptions WHERE track_id = ? AND label = ?",
        )
        .get(track, label)?.n === 1
    );
  }

  // The Track an Item belongs to, resolved through its linked Concepts (item_concepts ->
  // concepts.track_id). An Item links ≥1 Concept, all in one Track (Concepts are Track-scoped),
  // so the first row is authoritative. null when the Item links no stored Concept yet (the propose
  // seam reads the proposal's conceptLinks directly instead in that case).
  trackOfItem(item: string): string | null {
    return (
      this.db
        .query<{ track_id: string }, [string]>(
          `SELECT c.track_id FROM item_concepts ic JOIN concepts c ON c.id = ic.concept_id
           WHERE ic.item_id = ? LIMIT 1`,
        )
        .get(item)?.track_id ?? null
    );
  }

  // The Track a Concept belongs to (Concepts are Track-scoped). Used by the propose seam to find
  // the vocabulary a proposed Item's misconception refs must validate against, before the Item's
  // item_concepts rows exist.
  trackOfConcept(concept: string): string | null {
    return (
      this.db
        .query<{ track_id: string }, [string]>("SELECT track_id FROM concepts WHERE id = ?")
        .get(concept)?.track_id ?? null
    );
  }

  // Mint a misconception tag into a Track's controlled vocabulary (plans/11 §5; bugs H3/H4). The
  // daemon owns the slug (H4): the agent's chosen `label` is canonicalized into a stable `tag`
  // (slugMisconception) so a typo or a stray space never becomes a second tag-as-identity — the same
  // label always resolves to the same tag, and that tag is what the propose seam validates against.
  // Returns the canonical tag + whether the row was freshly inserted (false on an idempotent re-mint,
  // since ON CONFLICT upserts the description), so the agent references exactly what it got and can
  // tell a fresh mint from a no-op (the loop the refusal opened closes here).
  mintMisconception(
    track: string,
    label: string,
    description: string,
    session: string,
    tainted: boolean,
  ): { track: string; tag: string; created: boolean } {
    const tag = slugMisconception(label);
    const created = !this.misconceptionExists(track, tag);
    this.db
      .query(
        `INSERT INTO misconceptions (track_id, label, description, birth_session, tainted)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(track_id, label) DO UPDATE SET description = excluded.description`,
      )
      // Tainted if asked OR the session is tainted, so a misconception minted from ingested material
      // re-taints a later reader (ADR-0020), consistent with the other text-bearing writes.
      .run(track, tag, description, session, tainted || this.sessionRestricted(session) ? 1 : 0);
    return { track, tag, created };
  }

  // --- record(signal): one transaction per Signal -----------------------------------

  // Exactly one SQLite transaction per Signal, updating the Concept-graph-linked records,
  // FSRS queue, and Episode/Activity log together (doc 6 §1). The Grader maps the outcome
  // to a grade behind this seam; the raw GradeReport is retained in full alongside the
  // derived FSRS grade (plans/08).
  record(signal: Signal, session: string): Result<void> {
    switch (signal.kind) {
      case "attempted":
        return this.recordAttempt(signal, session);
      case "hint_taken":
        // Escalation state already advanced by nextHintLevel; this is the delivery fact. It is
        // a pedagogically meaningful moment, so it is logged to the Episode.
        return this.db.transaction(() => {
          this.appendMoment(session, "hint_taken", signal.item, this.sessionRestricted(session));
          return ok(undefined);
        })();
      case "revealed": {
        const gate = this.mayReveal(signal.item);
        if (!gate.ok) return gate;
        return this.recordReveal(signal, session);
      }
      case "item_ratified": {
        // The item_ratified Signal carries only a `diff` string for an edit (plans/10), which
        // cannot reconstruct a full Item — applying it would silently ratify the stale pre-edit
        // body. So the Signal path handles only keep/drop; an `edited` verdict is steered to the
        // direct `ratify` call, which carries the full edited Item. The two paths must not
        // diverge silently (finding): the Signal never stores an unapplied edit.
        if (signal.decision.verdict === "edited") {
          return refuse(
            "item_ratified",
            "an edited verdict cannot ride the item_ratified Signal (it carries only a diff, not the full Item); ratify the edited Item directly",
            [{ method: "ratify", description: "call ratify(item, 'edited', editedItem) directly" }],
          );
        }
        return this.db.transaction(() => {
          const r = this.ratify(signal.item, signal.decision.verdict);
          if (!r.ok) return { ok: false as const, refusal: r.refusal };
          this.appendMoment(
            session,
            `item_${signal.decision.verdict}`,
            signal.item,
            this.sessionRestricted(session),
          );
          return ok(undefined);
        })();
      }
      case "syllabus_ratified":
        this.ratifySyllabus(signal.track, signal.approved);
        return ok(undefined);
      case "syllabus_progressed":
        // The Signal path runs the SAME mint-before-done gate as the direct call/route (ADR-0005):
        // a `done` with no attempted linked Item is a Refusal here too — no bypass through record().
        return this.progressSyllabus(signal.track, signal.concept, signal.status);
      case "exit_ticket_completed":
        return ok(undefined);
    }
  }

  private recordAttempt(
    signal: Extract<Signal, { kind: "attempted" }>,
    session: string,
  ): Result<void> {
    const row = this.itemRow(signal.item);
    if (!row) return refuse("attempted", `no such item ${signal.item}`);
    const now = this.clock();
    const grade = gradeOfOutcome(signal.outcome, signal.hintsUsed);
    const prev = row.fsrs ? (JSON.parse(row.fsrs) as Item["fsrs"]) : undefined;
    // Same-day re-attempts are Activities, not reviews: scheduling updates only when the
    // Item is due (plans/08). Drilling a fresh Item does not advance its schedule.
    const due = prev !== undefined && new Date(prev.due).getTime() <= now;
    return this.db.transaction(() => {
      this.db
        .query("INSERT INTO item_attempts (item_id, activity_id, attempted_ms) VALUES (?, ?, ?)")
        .run(signal.item, signal.activity, now);
      let scheduled = 0;
      if (prev !== undefined && due) {
        const next = schedule(prev, grade, now);
        const item: Item = { ...this.rowToItem(row), fsrs: next };
        this.db
          .query("UPDATE items SET content = ?, fsrs = ? WHERE id = ?")
          .run(JSON.stringify(item), JSON.stringify(next), signal.item);
        scheduled = 1;
      }
      this.db
        .query(
          `INSERT INTO grade_reports (item_id, activity_id, recorded_ms, raw, fsrs_grade, scheduled)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(signal.item, signal.activity, now, JSON.stringify(signal.outcome), grade, scheduled);
      // The attempt is an Episode moment, appended in the same transaction (doc 6 §1).
      this.appendMoment(session, "attempted", signal.item, this.sessionRestricted(session));
      return ok(undefined);
    })();
  }

  // A learner-initiated reveal is a scheduling-affecting offloading signal (doc 8): post-attempt
  // (the gate guarantees a prior attempt) it maps to a deterministic Again lapse. Subject to the
  // same due-only rule as a real attempt — drilling a not-yet-due Item then revealing does not
  // advance its schedule. An agent-driven reveal (learnerInitiated false) is not the learner
  // offloading, so it carries no grade. The FSRS update and the grade_report ride one transaction
  // (doc 6 §1). Reveal carries no Activity (the Signal has none), so the grade_report's
  // activity_id is null.
  private recordReveal(
    signal: Extract<Signal, { kind: "revealed" }>,
    session: string,
  ): Result<void> {
    if (!signal.learnerInitiated) return ok(undefined);
    const row = this.itemRow(signal.item);
    if (!row) return refuse("revealed", `no such item ${signal.item}`);
    const now = this.clock();
    const prev = row.fsrs ? (JSON.parse(row.fsrs) as Item["fsrs"]) : undefined;
    const due = prev !== undefined && new Date(prev.due).getTime() <= now;
    return this.db.transaction(() => {
      let scheduled = 0;
      if (prev !== undefined && due) {
        const next = schedule(prev, "again", now);
        const item: Item = { ...this.rowToItem(row), fsrs: next };
        this.db
          .query("UPDATE items SET content = ?, fsrs = ? WHERE id = ?")
          .run(JSON.stringify(item), JSON.stringify(next), signal.item);
        scheduled = 1;
      }
      this.db
        .query(
          `INSERT INTO grade_reports (item_id, activity_id, recorded_ms, raw, fsrs_grade, scheduled)
           VALUES (?, NULL, ?, ?, 'again', ?)`,
        )
        .run(signal.item, now, JSON.stringify({ reveal: true, learnerInitiated: true }), scheduled);
      // The reveal is an Episode moment (the offloading fact), appended in the same transaction.
      this.appendMoment(session, "revealed", signal.item, this.sessionRestricted(session));
      return ok(undefined);
    })();
  }

  // --- Reads ------------------------------------------------------------------------

  itemState(item: string): Item | undefined {
    const row = this.itemRow(item);
    return row ? this.rowToItem(row) : undefined;
  }

  // Items born in a Session that reached at least ratified (kept/edited), newest first. The
  // exit ticket at a lesson session's close is composed from these — "what you just learned this
  // sitting" (CONTEXT: exit ticket), the bookend to the cold-resume recap. A session where
  // nothing was learned yields an empty list and thus an empty ticket, which is correct.
  ratifiedItemsOfSession(session: string): Item[] {
    return this.db
      .query<ItemRow, [string]>(
        "SELECT * FROM items WHERE session_id = ? AND status IN ('ratified', 'scheduled') ORDER BY rowid",
      )
      .all(session)
      .map((r) => this.rowToItem(r));
  }

  // Review-eligible Items whose FSRS due time has arrived. Scheduled-only (unratified
  // never schedules, so it never appears here). `track` scopes to one Track's due queue (a
  // Track resume's recap, CONTEXT); omitted, it spans all Tracks (the cross-Track Review
  // session, "Review spans all Tracks", CONTEXT). Items are Track-scoped through their
  // Concepts. ORDER BY i.rowid makes the scan order explicit, not incidental rowid order, so
  // the Conductor's interleave is replay-stable by guarantee, not by chance (ADR-0010).
  dueReviews(nowMs = this.clock(), track?: string): Item[] {
    const rows = track
      ? this.db
          .query<ItemRow, [string]>(
            `SELECT DISTINCT i.* FROM items i
             JOIN item_concepts ic ON ic.item_id = i.id
             JOIN concepts c ON c.id = ic.concept_id
             WHERE c.track_id = ? AND i.status = 'scheduled'
             ORDER BY i.rowid`,
          )
          .all(track)
      : this.db
          .query<ItemRow, []>("SELECT * FROM items WHERE status = 'scheduled' ORDER BY rowid")
          .all();
    return rows
      .map((r) => this.rowToItem(r))
      .filter((i) => i.fsrs !== undefined && new Date(i.fsrs.due).getTime() <= nowMs);
  }

  // Mastery = coverage × retention (plans/11 §2), both FSRS-derived. Coverage = distinct
  // ratified-and-attempted linked Items over target_n. Untested ≠ zero: a Concept with no
  // evidence returns undefined mastery (rendered as unexplored, never failing).
  mastery(concept: string, nowMs = this.clock()): Mastery {
    const items = this.db
      .query<ItemRow, [string]>(
        `SELECT i.* FROM items i
         JOIN item_concepts ic ON ic.item_id = i.id
         WHERE ic.concept_id = ? AND i.status = 'scheduled' AND i.fsrs IS NOT NULL
         ORDER BY i.rowid`,
      )
      .all(concept)
      .map((r) => this.rowToItem(r));
    const attempted = items.filter((i) => this.attemptCount(i.id) > 0);
    if (attempted.length === 0) {
      return { concept, coverage: 0, retention: undefined, mastery: undefined };
    }
    const coverage = Math.min(1, attempted.length / COVERAGE_TARGET_N);
    const rs = attempted.map((i) => retrievability(i.fsrs, nowMs) ?? 0);
    const retention = rs.reduce((a, b) => a + b, 0) / rs.length;
    return { concept, coverage, retention, mastery: coverage * retention };
  }

  // Decay-aware planning (v0.4 exit #3): for each Concept in a Track that has scheduled+attempted
  // evidence, when does it next slip below `threshold` recall? Concept ids + NUMBERS only — no
  // label/text, so no taint seam (like mastery). Each Concept's `dropInDays` is its SOONEST-dropping
  // Item's (the most fragile card sets the Concept's risk), computed from the stored stability via the
  // pure FSRS-6 inversion (predictedDropMs) — no scheduler mutation, no network. Concepts with no
  // attempted evidence are OMITTED (nothing to forecast), never a fake 0. Sorted by soonest drop, then
  // concept id ASC as the total tiebreaker — so a wake snapshot built from this stays byte-stable in
  // the frozen prefix (ADR-0011) even when two Concepts drop on the same tick.
  decayForecast(track: string, threshold = 0.9, nowMs = this.clock()): ConceptDecay[] {
    const concepts = this.db
      .query<{ id: string }, [string]>("SELECT id FROM concepts WHERE track_id = ? ORDER BY id")
      .all(track);
    const out: ConceptDecay[] = [];
    for (const { id } of concepts) {
      const items = this.db
        .query<ItemRow, [string]>(
          `SELECT i.* FROM items i
           JOIN item_concepts ic ON ic.item_id = i.id
           WHERE ic.concept_id = ? AND i.status = 'scheduled' AND i.fsrs IS NOT NULL
           ORDER BY i.rowid`,
        )
        .all(id)
        .map((r) => this.rowToItem(r))
        .filter((i) => this.attemptCount(i.id) > 0 && i.fsrs !== undefined);
      if (items.length === 0) continue;
      // The Concept's most fragile card: the smallest predicted drop-ms drives its risk. A card with
      // no drop prediction (no lastReview — can't happen here, attempted ⇒ reviewed) is skipped.
      let soonest: { state: FsrsState; dropMs: number } | undefined;
      for (const i of items) {
        const fsrs = i.fsrs;
        if (!fsrs) continue;
        const dropMs = predictedDropMs(fsrs, threshold, nowMs);
        if (dropMs === undefined) continue;
        if (!soonest || dropMs < soonest.dropMs) soonest = { state: fsrs, dropMs };
      }
      if (!soonest) continue;
      // CONTINUOUS elapsed days since the fragile Item's last review — the same forgetting curve the drop
      // time uses, so retention and dropInDays agree. ts-fsrs's get_retrievability FLOORS elapsed to whole
      // days, which would read "retention 100%, drops in 0.2d" for a sub-day card; curveRetrievability on
      // the continuous elapsed is internally consistent.
      const lastReviewMs = soonest.state.lastReview
        ? new Date(soonest.state.lastReview).getTime()
        : nowMs;
      const elapsedDays = Math.max(0, (nowMs - lastReviewMs) / 86_400_000);
      out.push({
        concept: id,
        // The fragile Item's OWN current recall — paired with ITS drop time below, so "retention X%,
        // drops in Yd" is one coherent card about one Item, never a concept-average recall reported
        // next to a single card's drop (which read as self-contradictory, e.g. "94%, drops in 0.0d").
        retention: curveRetrievability(elapsedDays, soonest.state.stability),
        stability: soonest.state.stability,
        dropInDays: Math.max(0, (soonest.dropMs - nowMs) / 86_400_000),
      });
    }
    return out.sort((a, b) => a.dropInDays - b.dropInDays || (a.concept < b.concept ? -1 : 1));
  }

  // The interleaving nudge (Phase 5a): the EARLIER ratified Concepts in a Track that have due reviews
  // right now, so when the agent teaches Concept N it can weave in a quick retrieval of an earlier one
  // — the documented fix for the retrieval-transfer ceiling (interleaving + spacing beats blocked
  // practice). Pedagogy as a server-side READ, not a prompt claim: the candidates are derived from the
  // ratified arc's cursor (syllabusState) and live FSRS due state (dueReviews), so the agent cannot
  // interleave a Concept that isn't actually due or isn't actually earlier. "Earlier" = a ratified
  // entry whose position is STRICTLY BEFORE the cursor (the Concept being taught now); when the arc is
  // complete (no cursor) every ratified Concept is fair game (all of it is "earlier" than nothing-left).
  // Concept ids + NUMBERS only — no label/text — so the route carries no taint seam, like decayForecast.
  // Sorted most-due first, then position ASC, then concept id — a total order, so a wake snapshot built
  // from this stays byte-stable in the frozen prefix (ADR-0011). Empty when nothing earlier is due.
  interleaveDue(track: string, nowMs = this.clock()): ConceptInterleave[] {
    const state = this.syllabusState(track);
    // The cursor's position bounds "earlier": entries strictly before it. No cursor (arc done/empty)
    // → every ratified entry qualifies (cutoff above any real position).
    const cursorPos =
      state.current !== null
        ? (state.entries.find((e) => e.concept === state.current)?.position ??
          Number.POSITIVE_INFINITY)
        : Number.POSITIVE_INFINITY;
    // Bucket the Track's currently-due Items by their first Concept link (the same first-link bucketing
    // interleaveByConcept uses), so a due count per Concept comes from ONE dueReviews scan.
    const dueByConcept = new Map<string, number>();
    for (const item of this.dueReviews(nowMs, track)) {
      const concept = item.conceptLinks[0];
      if (concept === undefined) continue;
      dueByConcept.set(concept, (dueByConcept.get(concept) ?? 0) + 1);
    }
    const out: ConceptInterleave[] = [];
    for (const entry of state.entries) {
      if (!entry.ratified || entry.position >= cursorPos) continue;
      const due = dueByConcept.get(entry.concept) ?? 0;
      if (due === 0) continue;
      out.push({ concept: entry.concept, position: entry.position, due });
    }
    return out.sort(
      (a, b) => b.due - a.due || a.position - b.position || (a.concept < b.concept ? -1 : 1),
    );
  }

  // Record-shaped struggle (v0.2; doc 6 §4: "the Registrar derives record-shaped struggle —
  // wrong-streaks, hint depth, immediate-reveal rate — queryable forever"). Queried from the
  // existing tables (grade_reports, hint_state, item_attempts), scoped to a session's recent
  // Items so the picture is local to what is being worked on now. Strictly observational — this
  // is read-only and never touches FSRS state or parameters (doc 8 honesty header): it shapes the
  // Digest the agent reads, not a grade. Returns the record-shaped half of a StrugglePicture; the
  // Digest composes it with the EventDigest's stream-shaped half.
  //
  // "Recent Items" = the distinct Items this session attempted, newest attempt first, capped. A
  // session that attempted nothing yields an empty snapshot, which composes to no struggle.
  struggleSnapshot(
    session: string,
    limit = 8,
  ): {
    wrongStreaks: { item: string; streak: number }[];
    hintDepth: { item: string; maxLevel: number }[];
    immediateRevealRate?: number;
  } {
    const items = this.db
      .query<{ item_id: string; last_ms: number }, [string, number]>(
        `SELECT a.item_id AS item_id, MAX(a.attempted_ms) AS last_ms
         FROM item_attempts a JOIN items i ON i.id = a.item_id
         WHERE i.session_id = ? GROUP BY a.item_id ORDER BY last_ms DESC LIMIT ?`,
      )
      .all(session, limit)
      .map((r) => r.item_id);

    const wrongStreaks: { item: string; streak: number }[] = [];
    const hintDepth: { item: string; maxLevel: number }[] = [];
    let attempts = 0;
    let reveals = 0;
    for (const item of items) {
      // The graded attempts on this Item, newest first. A deterministic attempt's correctness is
      // raw.correct; a reveal report (fsrs_grade 'again', raw.reveal) is a learner offload, not an
      // attempt. The wrong-streak is the run of consecutive wrong attempts from the newest.
      const reports = this.db
        .query<{ raw: string; fsrs_grade: string }, [string]>(
          "SELECT raw, fsrs_grade FROM grade_reports WHERE item_id = ? ORDER BY id DESC",
        )
        .all(item);
      let streak = 0;
      let ended = false;
      for (const r of reports) {
        const raw = JSON.parse(r.raw) as { correct?: boolean; reveal?: boolean };
        if (raw.reveal) {
          reveals += 1;
          continue;
        }
        attempts += 1;
        if (!ended) {
          if (raw.correct === false) streak += 1;
          else ended = true;
        }
      }
      if (streak > 0) wrongStreaks.push({ item, streak });
      const hint = this.db
        .query<{ max_level: number }, [string]>(
          "SELECT max_level FROM hint_state WHERE item_id = ?",
        )
        .get(item);
      if (hint && hint.max_level >= 1) {
        hintDepth.push({ item, maxLevel: Math.min(3, hint.max_level) });
      }
    }
    // A rate of 0/0 is undefined, not 0: omit it when there is no attempt history to take a rate
    // over, so the agent never reads "0% offloading" from a session that never attempted anything.
    return {
      wrongStreaks,
      hintDepth,
      immediateRevealRate: attempts > 0 ? reveals / attempts : undefined,
    };
  }

  // Offloading-health metrics over a clock window (v0.2; doc 8/D-9). Read-only, delegated to the
  // metrics module (plain functions over the db, like the Grader). FSRS-untouching: it counts
  // attempts/reveals/hint depth, never reschedules. `toMs` defaults to the injected clock; `fromMs`
  // null = all time. `track` scopes to one Track's Items, null spans all.
  offloadingMetrics(
    toMs = this.clock(),
    fromMs: number | null = null,
    track: string | null = null,
  ) {
    return offloadingMetrics(this.db, toMs, fromMs, track) satisfies OffloadingMetrics;
  }

  // The longitudinal learning-outcome signal (Phase 5b/5c; doc 8/D-9): N-day retention of taught
  // Items + the unassisted-success delta over time. Read-only, delegated to the metrics module like
  // offloadingMetrics — FSRS-untouching (it reads the forgetting curve, never reschedules). `toMs`
  // defaults to the injected clock (the live retention is clock-relative); `track` scopes to one
  // Track's Items, null spans all. This is the EVIDENCE the offloading-health dashboard pairs with —
  // effortful friction reading as progress instead of "feels worse".
  retentionTrend(toMs = this.clock(), track: string | null = null) {
    return retentionTrend(this.db, toMs, track) satisfies RetentionTrend;
  }

  private attemptCount(item: string): number {
    return (
      this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM item_attempts WHERE item_id = ?")
        .get(item)?.n ?? 0
    );
  }

  // --- Internal helpers -------------------------------------------------------------

  private itemRow(item: string): ItemRow | null {
    return this.db.query<ItemRow, [string]>("SELECT * FROM items WHERE id = ?").get(item);
  }

  private rowToItem(row: ItemRow): Item {
    const content = JSON.parse(row.content) as Item;
    return ItemSchema.parse({ ...content, status: row.status });
  }

  provenanceOf(item: string): Provenance | undefined {
    const row = this.itemRow(item);
    if (!row) return undefined;
    return { sessionId: row.birth_session, tainted: row.tainted === 1 };
  }

  // Provenance of a Concept by id, off its own birth_session + tainted columns (the upsertConcept
  // write stamps both). The Concept LABEL is text-bearing learner memory, so a route that returns a
  // Concept's label (placeTrack's siblings) loads it through this to propagate taint by id — the
  // same ADR-0020 memory-out guarantee provenanceOf gives Items.
  provenanceOfConcept(concept: string): Provenance | undefined {
    const row = this.db
      .query<{ birth_session: string; tainted: number }, [string]>(
        "SELECT birth_session, tainted FROM concepts WHERE id = ?",
      )
      .get(concept);
    if (!row) return undefined;
    return { sessionId: row.birth_session, tainted: row.tainted === 1 };
  }

  // --- The Socratic turn loop (spec 12 §6) ------------------------------------------------------
  //
  // The turn rows are the record; everything else is derived by turn-rules.ts. The plan rides turn 1.
  // Its subskills are Concepts with ids `<track>/<key>`, so the short keys the model uses cannot
  // collide across Tracks. An older Syllabus of the Track is not read or changed. A card is a turn
  // row with an FSRS state; a re-test or a review is a new row that names its card (retest_of).

  setSessionPosture(session: string, posture: "teach" | "answer"): void {
    this.db.query("UPDATE sessions SET posture = ? WHERE id = ?").run(posture, session);
  }

  setTargetLevel(track: string, level: number): void {
    this.db.query("UPDATE tracks SET target_level = ? WHERE id = ?").run(level, track);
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
          reply: string | null;
          verdict: string | null;
          misconception: string | null;
          retest_of: number | null;
          due_ms: number | null;
        },
        [string]
      >(
        `SELECT n, phase, question, explain, reply, verdict, misconception, retest_of, due_ms
         FROM turns WHERE track_id = ? ORDER BY n`,
      )
      .all(track)
      .map((r): TurnRow => {
        return {
          n: r.n,
          phase: RowPhaseSchema.parse(r.phase),
          question: QuestionSchema.parse(JSON.parse(r.question)),
          ...(r.explain ? { explain: r.explain } : {}),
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

  // Everything the agent and the renderer need about the loop, read in one call. `exchanges` holds
  // the most recent turns; the agent shows the model at most the last 12.
  trackState(session: string): Result<TrackState> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("trackState", `session ${session} has no Track`);
    const topic = this.db
      .query<{ topic: string }, [string]>("SELECT topic FROM tracks WHERE id = ?")
      .get(track)?.topic;
    const posture = this.db
      .query<{ posture: string }, [string]>("SELECT posture FROM sessions WHERE id = ?")
      .get(session)?.posture;
    const rows = this.turnRows(track);
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const phase = phaseOf(plan, rows, target);
    return ok({
      track,
      topic: topic ?? track,
      posture: posture === "answer" ? "answer" : "teach",
      targetLevel: target,
      phase,
      placement: {
        asked: lessonRows(rows).filter((r) => r.phase === "placement").length,
        length: plan.length === 0 ? 0 : placementLength(plan.length),
      },
      final: finalOf(plan, rows, target),
      concepts: levelsOf(plan, rows, target),
      explainAllowed: explainAllowed(plan, rows, target),
      turns: rows.length,
      owed: phase !== "done" && turnOwed(rows),
      endsIfCorrect: endsIfCorrect(plan, rows, target),
      weakest: weakestOf(plan, rows),
      exchanges: rows.slice(-TRACK_STATE_EXCHANGES).map(exchangeOf),
    });
  }

  // The provenance of the text trackState hands a session (ADR-0020): every turn row of the session's
  // Track, the plan included.
  turnProvenance(session: string): Provenance[] {
    const track = this.trackOfSession(session);
    if (track === null) return [];
    return this.db
      .query<{ session_id: string; tainted: number }, [string]>(
        "SELECT session_id, tainted FROM turns WHERE track_id = ?",
      )
      .all(track)
      .map((r) => ({ sessionId: r.session_id, tainted: r.tainted === 1 }));
  }

  private levelsNow(track: string): ConceptLevel[] {
    return levelsOf(this.turnPlan(track), this.turnRows(track), this.targetLevel(track));
  }

  // A Track's skill map, by Track: no session needed, so `tuitor model` and home can read it. Display
  // only (never loaded into a session), like subjectOverview: no taint seam.
  skillMap(track: string, nowMs = this.clock()): SkillMap {
    const rows = this.turnRows(track);
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const levels = levelsOf(plan, rows, target);
    const topic = this.db
      .query<{ topic: string }, [string]>("SELECT topic FROM tracks WHERE id = ?")
      .get(track)?.topic;
    return {
      track,
      topic: topic ?? track,
      targetLevel: target,
      phase: phaseOf(plan, rows, target),
      overall: overallOf(levels, target),
      concepts: levels.map((l) => {
        const on = rows.filter((r) => r.question.concept === l.id);
        return {
          ...l,
          due: on.filter((r) => r.dueMs !== undefined && r.dueMs <= nowMs).length,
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

  // A new row that asks card `card` again (its question and Concept copied, its taint carried).
  private askAgain(
    track: string,
    session: string,
    card: number,
    phase: "teach" | "review",
    now: number,
  ): number {
    const n = this.turnRows(track).length + 1;
    this.db
      .query(
        `INSERT INTO turns (track_id, n, session_id, phase, concept_id, question, asked_ms, retest_of, tainted)
         SELECT track_id, ?, ?, ?, concept_id, question, ?, n, MAX(tainted, ?)
         FROM turns WHERE track_id = ? AND n = ?`,
      )
      .run(n, session, phase, now, this.sessionRestricted(session) ? 1 : 0, track, card);
    return n;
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
    const reason = refuseTurn(plan, rows, target, turn, runTests);
    if (reason !== undefined)
      return refuse("tutorTurn", reason, [
        { method: "tutorTurn", description: "send a corrected turn" },
      ]);
    const graded = withGrade(rows, turn.grade?.verdict);
    const phase = phaseOf(turn.plan ?? plan, graded, target);
    const before = levelsOf(plan, rows, target);
    const now = this.clock();
    const tainted = this.sessionRestricted(session) ? 1 : 0;
    const conceptId = (key: string) => `${track}/${key}`;
    this.db.transaction(() => {
      for (const p of turn.plan ?? []) {
        this.upsertConcept(conceptId(p.id), p.label, track, [], session, false);
      }
      const last = lessonRows(rows).at(-1);
      if (turn.grade && last) {
        this.db
          .query("UPDATE turns SET verdict = ?, misconception = ? WHERE track_id = ? AND n = ?")
          .run(turn.grade.verdict, turn.grade.misconception ?? null, track, last.n);
        this.settleCard(track, graded, last.n, now);
      }
      const q = turn.question;
      if (q === undefined || phase === "start" || phase === "done") return;
      this.db
        .query(
          `INSERT INTO turns (track_id, n, session_id, phase, concept_id, plan, question, explain, asked_ms, tainted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          track,
          turn.turn,
          session,
          phase,
          conceptId(q.concept),
          turn.plan ? JSON.stringify(turn.plan) : null,
          JSON.stringify(q),
          turn.explain ? turn.explain : null,
          now,
          tainted,
        );
    })();
    return ok({ turn: turn.turn, changes: levelChanges(before, this.levelsNow(track)) });
  }

  // Record the learner's reply to the open lesson question, graded by the daemon when it can be
  // (gradeReply): an option of a multiple-choice question, code (its tests run through `runTests`), and
  // "just tell me" on a test question. A graded reply settles its card, and may bring the app's own
  // re-test of another card (retestCard). When the tutor already owes a turn, nothing is recorded: the
  // call only wakes the tutor again (`recorded: false`), which is also how a failed turn retries.
  recordReply(
    session: string,
    answer: AnswerParams,
    runTests: RunTests,
  ): Result<
    | { recorded: false }
    | { recorded: true; verdict?: Verdict; changes: LevelChange[]; retest?: number }
  > {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("answer", `session ${session} has no Track`);
    const rows = this.turnRows(track);
    const last = lessonRows(rows).at(-1);
    if (last === undefined || turnOwed(rows)) return ok({ recorded: false });
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const before = levelsOf(plan, rows, target);
    let reply: Reply;
    if (answer.kind === "code") {
      const task = last.question.code;
      if (task === undefined) return refuse("answer", "the open question is not a code question");
      reply = { ...answer, run: runTests(answer.code, task) };
    } else {
      reply = answer;
    }
    const graded = gradeReply(last, reply);
    if ("refuse" in graded) return refuse("answer", graded.refuse);
    const verdict = graded.verdict;
    const now = this.clock();
    let retest: number | undefined;
    this.db.transaction(() => {
      this.db
        .query(
          `UPDATE turns SET reply = ?, replied_ms = ?, verdict = ?, tainted = MAX(tainted, ?)
           WHERE track_id = ? AND n = ?`,
        )
        .run(
          JSON.stringify(reply),
          now,
          verdict ?? null,
          this.sessionRestricted(session) ? 1 : 0,
          track,
          last.n,
        );
      if (verdict === undefined) return;
      this.settleCard(track, this.turnRows(track), last.n, now);
      const card = retestCard(plan, this.turnRows(track), target);
      if (card) retest = this.askAgain(track, session, card.n, "teach", now);
    })();
    const changes = levelChanges(before, this.levelsNow(track));
    return ok({
      recorded: true,
      ...(verdict ? { verdict } : {}),
      changes,
      ...(retest ? { retest } : {}),
    });
  }

  // The lesson question waiting for the learner's reply, if one is.
  openQuestion(session: string): Question | undefined {
    const track = this.trackOfSession(session);
    if (track === null) return undefined;
    const rows = this.turnRows(track);
    return turnOwed(rows) ? undefined : lessonRows(rows).at(-1)?.question;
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

  // The cards due now across every Track, for `tuitor review`: oldest due first, no two in a row on
  // the same Concept when another is due, at most `max`.
  dueCards(max: number, nowMs = this.clock()): DueCard[] {
    const due = this.db
      .query<
        {
          track_id: string;
          topic: string;
          n: number;
          concept_id: string;
          label: string;
          question: string;
          session_id: string;
          tainted: number;
        },
        [number]
      >(
        `SELECT t.track_id, tr.topic, t.n, t.concept_id, c.label, t.question, t.session_id, t.tainted
         FROM turns t JOIN tracks tr ON tr.id = t.track_id JOIN concepts c ON c.id = t.concept_id
         WHERE t.due_ms IS NOT NULL AND t.due_ms <= ? ORDER BY t.due_ms, t.track_id, t.n`,
      )
      .all(nowMs);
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
      provenance: { sessionId: r.session_id, tainted: r.tainted === 1 },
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
    this.db.transaction(() => {
      const n = this.askAgain(p.track, session, p.card, "review", now);
      this.db
        .query(
          "UPDATE turns SET reply = ?, replied_ms = ?, verdict = ? WHERE track_id = ? AND n = ?",
        )
        .run(JSON.stringify(reply), now, verdict, p.track, n);
      this.settleCard(p.track, this.turnRows(p.track), n, now);
    })();
    const dueMs = this.turnRows(p.track).find((r) => r.n === p.card)?.dueMs ?? now;
    return ok({
      verdict,
      changes: levelChanges(before, this.levelsNow(p.track)),
      dueMs,
      ...(reply.kind === "code" ? { run: reply.run } : {}),
    });
  }
}

// How many recent turns trackState returns (the renderer repaints them on attach).
const TRACK_STATE_EXCHANGES = 40;

function exchangeOf(r: TurnRow): Exchange {
  return {
    turn: r.n,
    phase: r.phase,
    ...(r.retestOf !== undefined ? { retestOf: r.retestOf } : {}),
    question: r.question,
    ...(r.explain ? { explain: r.explain } : {}),
    ...(r.reply ? { reply: r.reply } : {}),
    ...(r.verdict ? { verdict: r.verdict } : {}),
    ...(r.misconception ? { misconception: r.misconception } : {}),
  };
}

// A Session maps to one Episode (CONTEXT). The Episode id is derived from the session id so the
// 1:1 is structural and an Item proposed in a session can find its Episode without a lookup.
function episodeIdOf(session: string): string {
  return `episode:${session}`;
}

// Canonicalize a misconception tag from the agent's chosen label (bug H4): lowercase, with each run
// of characters that are NOT alphanumerics-or-separators collapsed to a single `_`, then any leading/
// trailing separator trimmed. `-` and `_` are already valid tag separators, so an already-canonical
// tag (`borrow_vs_move`, `alias-vs-copy`) is a fixed point — only typos, spaces, and stray punctuation
// are normalized. The daemon — not the agent's raw keystrokes — owns the identity, so a slip never
// mints a second tag for the same misconception. Exported so the propose seam slugs the agent's
// references the SAME way before validating them, closing the mint→reference loop on one canonical form.
export function slugMisconception(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^[_-]+|[_-]+$/g, "") || "untagged"
  );
}

// The fade rule (S2; expertise reversal), in one place so the screen and the agent's planner agree.
// Monotone in mastery: undefined (never seen) or below FADED_AT → full-worked; [FADED_AT, BARE_AT) →
// faded; at/above BARE_AT → bare. Pure — no clock, no DB — so it is unit-testable as a function of one
// number and the thresholds can be tuned in one edit.
export function scaffoldLevel(mastery: number | undefined): ScaffoldLevel {
  if (mastery === undefined || mastery < FADED_AT) return "full-worked";
  if (mastery < BARE_AT) return "faded";
  return "bare";
}

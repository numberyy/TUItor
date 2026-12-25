import type { Database } from "bun:sqlite";
import { planTurnGuidance } from "@tuitor/orchestrator";
import {
  type AnswerParams,
  type CheckKindStats,
  type Clarification,
  type ConceptLevel,
  type DueCard,
  type Exchange,
  type FsrsState,
  FsrsState as FsrsStateSchema,
  GradeEvidence as GradeEvidenceSchema,
  type KnowledgeConcept,
  type KnowledgeMisconception,
  type KnowledgeOverview,
  type LearnerProfile,
  type LevelChange,
  Picture as PictureSchema,
  Plan,
  type PlanEntry,
  type Preference,
  type ProfileAnchor,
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
  TurnKind as TurnKindSchema,
  TurnStatus as TurnStatusSchema,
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
  rowConcept,
  stepsAllowed,
  type TurnRow,
  trackConceptsOf,
  turnOwed,
  weakestOf,
  withGrade,
} from "./turn-rules";

// The Registrar (CONTEXT; ADR-0005, Spec 20): the single writer of learner memory and hard academic
// preconditions. Soft pedagogical planning lives purely in @tuitor/orchestrator.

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

export type TrackCounts = { concepts: number; turns: number; sessions: number };

const QUICK_TRACKS =
  "SELECT track_id FROM sessions GROUP BY track_id HAVING SUM(posture != 'answer') = 0";

function slugifyId(prefix: string, text: string, nowMs: number): string {
  let slug = "";
  let prevDash = true;
  for (const ch of text.toLowerCase()) {
    const code = ch.charCodeAt(0);
    const isAlnum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlnum) {
      slug += ch;
      prevDash = false;
      if (slug.length >= 28) break;
    } else if (!prevDash) {
      slug += "-";
      prevDash = true;
      if (slug.length >= 28) break;
    }
  }
  while (slug.endsWith("-")) slug = slug.slice(0, -1);
  return `${prefix}:${slug || "item"}-${nowMs.toString(36)}`;
}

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
    this.db.query("DELETE FROM session_notes WHERE session_id = ?").run(session);
  }

  quickTracks(): string[] {
    return this.db
      .query<{ track_id: string }, []>(QUICK_TRACKS)
      .all()
      .map((row) => row.track_id);
  }

  trackOfSession(session: string): string | null {
    return (
      this.db
        .query<{ track_id: string }, [string]>("SELECT track_id FROM sessions WHERE id = ?")
        .get(session)?.track_id ?? null
    );
  }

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
      this.db.query("DELETE FROM preferences WHERE scope = ?").run(track);
      this.db.query("DELETE FROM tracks WHERE id = ?").run(track);
      return ok(counts);
    })();
  }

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

  // --- Learner Profile, Preferences & Cross-Track Knowledge Overview (Spec 20 Part 4) ---

  preferences(track?: string): Preference[] {
    const rows =
      track !== undefined
        ? this.db
            .query<{ id: string; scope: string; rule: string; created_at_ms: number }, [string]>(
              "SELECT id, scope, rule, created_at_ms FROM preferences WHERE scope = 'global' OR scope = ? ORDER BY created_at_ms, id",
            )
            .all(track)
        : this.db
            .query<{ id: string; scope: string; rule: string; created_at_ms: number }, []>(
              "SELECT id, scope, rule, created_at_ms FROM preferences ORDER BY created_at_ms, id",
            )
            .all();
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      rule: r.rule,
      createdAtMs: r.created_at_ms,
    }));
  }

  savePreference(scope: string, rawRule: string): Result<Preference> {
    const rule = rawRule.trim();
    if (rule.length === 0) return refuse("savePreference", "preference rule cannot be empty");
    if (scope !== "global" && !this.trackExists(scope)) {
      return refuse("savePreference", `track ${scope} does not exist`);
    }
    const existing = this.db
      .query<{ id: string; scope: string; rule: string; created_at_ms: number }, [string, string]>(
        "SELECT id, scope, rule, created_at_ms FROM preferences WHERE scope = ? AND lower(rule) = lower(?)",
      )
      .get(scope, rule);
    if (existing) {
      return ok({
        id: existing.id,
        scope: existing.scope,
        rule: existing.rule,
        createdAtMs: existing.created_at_ms,
      });
    }
    const now = this.clock();
    const id = slugifyId("pref", rule, now);
    this.db
      .query("INSERT INTO preferences (id, scope, rule, created_at_ms) VALUES (?, ?, ?, ?)")
      .run(id, scope, rule, now);
    return ok({ id, scope, rule, createdAtMs: now });
  }

  removePreference(id: string): Result<{ removed: true }> {
    const exists =
      this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM preferences WHERE id = ?")
        .get(id)?.n === 1;
    if (!exists) return refuse("removePreference", `preference "${id}" does not exist`);
    this.db.query("DELETE FROM preferences WHERE id = ?").run(id);
    return ok({ removed: true });
  }

  anchors(): ProfileAnchor[] {
    return this.db
      .query<{ id: string; domain: string; summary: string; updated_at_ms: number }, []>(
        "SELECT id, domain, summary, updated_at_ms FROM profile_anchors ORDER BY updated_at_ms DESC, id",
      )
      .all()
      .map((r) => ({
        id: r.id,
        domain: r.domain,
        summary: r.summary,
        updatedAtMs: r.updated_at_ms,
      }));
  }

  saveAnchor(rawDomain: string, rawSummary: string): Result<ProfileAnchor> {
    const domain = rawDomain.trim();
    const summary = rawSummary.trim();
    if (domain.length === 0 || summary.length === 0) {
      return refuse("saveAnchor", "domain and summary cannot be empty");
    }
    const now = this.clock();
    const existing = this.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM profile_anchors WHERE lower(domain) = lower(?)",
      )
      .get(domain);
    if (existing) {
      this.db
        .query("UPDATE profile_anchors SET domain = ?, summary = ?, updated_at_ms = ? WHERE id = ?")
        .run(domain, summary, now, existing.id);
      return ok({ id: existing.id, domain, summary, updatedAtMs: now });
    }
    const id = slugifyId("anchor", domain, now);
    this.db
      .query("INSERT INTO profile_anchors (id, domain, summary, updated_at_ms) VALUES (?, ?, ?, ?)")
      .run(id, domain, summary, now);
    return ok({ id, domain, summary, updatedAtMs: now });
  }

  removeAnchor(id: string): Result<{ removed: true }> {
    const exists =
      this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM profile_anchors WHERE id = ?")
        .get(id)?.n === 1;
    if (!exists) return refuse("removeAnchor", `anchor "${id}" does not exist`);
    this.db.query("DELETE FROM profile_anchors WHERE id = ?").run(id);
    return ok({ removed: true });
  }

  learnerProfile(nowMs = this.clock()): LearnerProfile {
    const overview = this.knowledgeOverview(nowMs);
    return overview.profile;
  }

  knowledgeOverview(nowMs = this.clock()): KnowledgeOverview {
    const trackRows = this.db
      .query<{ id: string }, []>(
        `SELECT id FROM tracks WHERE id NOT IN (${QUICK_TRACKS}) ORDER BY created_ms DESC, id`,
      )
      .all();

    const masteredFresh: KnowledgeConcept[] = [];
    const masteredFading: KnowledgeConcept[] = [];
    const inProgress: KnowledgeConcept[] = [];
    const openMisconceptions: KnowledgeMisconception[] = [];
    const kindTotals = new Map<"free" | "mcq" | "code", { total: number; correct: number }>([
      ["free", { total: 0, correct: 0 }],
      ["mcq", { total: 0, correct: 0 }],
      ["code", { total: 0, correct: 0 }],
    ]);
    let cardsDue = 0;

    for (const { id } of trackRows) {
      const map = this.skillMap(id, nowMs);
      const rows = this.turnRows(id);
      for (const r of rows) {
        if (r.status === "dismissed" || r.question === undefined || r.verdict === undefined)
          continue;
        const bucket = kindTotals.get(r.question.kind);
        if (bucket) {
          bucket.total++;
          if (r.verdict === "correct") bucket.correct++;
        }
      }
      for (const c of map.concepts) {
        cardsDue += c.due;
        const mastered = c.level >= map.targetLevel;
        const status = mastered
          ? c.due > 0
            ? "mastered_fading"
            : "mastered_fresh"
          : "in_progress";
        const entry: KnowledgeConcept = {
          track: id,
          topic: map.topic,
          concept: c.id,
          label: c.label,
          level: c.level,
          ...(c.provisional !== undefined ? { provisional: c.provisional } : {}),
          targetLevel: map.targetLevel,
          due: c.due,
          status,
          misconceptions: c.misconceptions,
        };
        if (status === "mastered_fresh") masteredFresh.push(entry);
        else if (status === "mastered_fading") masteredFading.push(entry);
        else inProgress.push(entry);

        for (const m of c.misconceptions) {
          openMisconceptions.push({
            track: id,
            topic: map.topic,
            concept: c.id,
            label: c.label,
            misconception: m,
          });
        }
      }
    }

    const accuracyByKind: CheckKindStats[] = (["free", "mcq", "code"] as const)
      .map((kind) => ({ kind, ...(kindTotals.get(kind) ?? { total: 0, correct: 0 }) }))
      .filter((s) => s.total > 0);

    const profile: LearnerProfile = {
      preferences: this.preferences(),
      anchors: this.anchors(),
      stats: {
        tracks: trackRows.length,
        conceptsMastered: masteredFresh.length + masteredFading.length,
        conceptsInProgress: inProgress.length,
        cardsDue,
        openMisconceptions: openMisconceptions.length,
        accuracyByKind,
      },
    };

    return { profile, masteredFresh, masteredFading, inProgress, openMisconceptions };
  }

  // --- Queued Mid-Flight Steering Notes -----------------------------------------------

  queueSessionNote(session: string, text: string): void {
    this.db
      .query("INSERT INTO session_notes (session_id, text, created_ms) VALUES (?, ?, ?)")
      .run(session, text, this.clock());
  }

  pendingNotes(session: string): string[] {
    return this.db
      .query<{ text: string }, [string]>(
        "SELECT text FROM session_notes WHERE session_id = ? ORDER BY id",
      )
      .all(session)
      .map((r) => r.text);
  }

  private ackSessionNotes(session: string, count?: number): void {
    if (count === undefined || count <= 0) return;
    this.db
      .query(
        `DELETE FROM session_notes WHERE id IN (
           SELECT id FROM session_notes WHERE session_id = ? ORDER BY id LIMIT ?
         )`,
      )
      .run(session, count);
  }

  // --- The Socratic / Teach-First Turn Loop -------------------------------------------

  setTargetLevel(track: string, level: number): void {
    const prev = this.targetLevel(track);
    if (level > prev) {
      this.db
        .query("UPDATE tracks SET target_level = ?, completed_ms = NULL WHERE id = ?")
        .run(level, track);
    } else {
      this.db.query("UPDATE tracks SET target_level = ? WHERE id = ?").run(level, track);
    }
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

  private trackCompleted(track: string): boolean {
    return (
      this.db
        .query<{ completed_ms: number | null }, [string]>(
          "SELECT completed_ms FROM tracks WHERE id = ?",
        )
        .get(track)?.completed_ms !== null
    );
  }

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
    const phase = phaseOf(
      plan,
      this.turnRows(track),
      this.targetLevel(track),
      this.trackCompleted(track),
    );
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

  recordSideHelp(session: string): Result<{ turn: number }> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("sideQuestion", `session ${session} has no Track`);
    if (this.posture(session) !== "teach") {
      return refuse("sideQuestion", "side questions are only for lesson sittings");
    }
    const rows = this.turnRows(track);
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const phase = phaseOf(plan, rows, target, this.trackCompleted(track));
    if (phase === "final" || phase === "capstone" || phase === "done") {
      return refuse(
        "sideQuestion",
        `side questions are disabled during ${phase} — answer the question or type "just tell me"`,
      );
    }
    const open = lessonRows(rows).at(-1);
    if (open === undefined || open.reply !== undefined || open.status === "dismissed") {
      return refuse("sideQuestion", "wait for the next turn before asking a side question");
    }
    if (open.retestOf !== undefined) {
      return refuse(
        "sideQuestion",
        'side questions are disabled during a re-test — answer the question or type "just tell me"',
      );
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
      .filter(
        (r): r is TurnRow & { question: Question } =>
          r.status === "active" &&
          r.question !== undefined &&
          r.retestOf === undefined &&
          r.verdict !== undefined,
      )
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

  private turnRows(track: string): TurnRow[] {
    const clarifications = new Map<number, Clarification[]>();
    const clarRows = this.db
      .query<
        { turn_n: number; question: string; answer: string; picture: string | null },
        [string]
      >(
        "SELECT turn_n, question, answer, picture FROM turn_clarifications WHERE track_id = ? ORDER BY id",
      )
      .all(track);
    for (const c of clarRows) {
      const list = clarifications.get(c.turn_n) ?? [];
      list.push({
        question: c.question,
        answer: c.answer,
        ...(c.picture ? { picture: PictureSchema.parse(JSON.parse(c.picture)) } : {}),
      });
      clarifications.set(c.turn_n, list);
    }

    const prefix = `${track}/`;
    return this.db
      .query<
        {
          n: number;
          phase: string;
          turn_kind: string;
          status: string;
          concept_id: string;
          question: string;
          explain: string | null;
          explain_concept: string | null;
          explain_picture: string | null;
          draft: string | null;
          steps_seen: number;
          side_help: number;
          reply: string | null;
          verdict: string | null;
          misconception: string | null;
          grade_evidence: string | null;
          retest_of: number | null;
          due_ms: number | null;
        },
        [string]
      >(
        `SELECT t.n, t.phase, t.turn_kind, t.status, t.concept_id, t.question, t.explain,
                t.explain_concept, t.explain_picture, t.draft, t.steps_seen, COALESCE(h.count, 0) AS side_help,
                t.reply, t.verdict, t.misconception, t.grade_evidence, t.retest_of, t.due_ms
         FROM turns t
         LEFT JOIN turn_side_help h ON h.track_id = t.track_id AND h.turn_n = t.n
         WHERE t.track_id = ? ORDER BY t.n`,
      )
      .all(track)
      .map((r): TurnRow => {
        const parsedQ =
          r.question === "null" ? undefined : QuestionSchema.parse(JSON.parse(r.question));
        const shortConcept = r.concept_id.startsWith(prefix)
          ? r.concept_id.slice(prefix.length)
          : r.concept_id;
        const turnClarifications = clarifications.get(r.n);
        return {
          n: r.n,
          phase: RowPhaseSchema.parse(r.phase),
          turnKind: TurnKindSchema.parse(r.turn_kind),
          status: TurnStatusSchema.parse(r.status),
          concept: parsedQ?.concept ?? shortConcept,
          ...(parsedQ ? { question: parsedQ } : {}),
          ...(r.explain ? { explain: r.explain } : {}),
          ...(r.explain_concept ? { explainConcept: r.explain_concept } : {}),
          ...(r.explain_picture
            ? { explainPicture: PictureSchema.parse(JSON.parse(r.explain_picture)) }
            : {}),
          ...(turnClarifications && turnClarifications.length > 0
            ? { clarifications: turnClarifications }
            : {}),
          ...(r.draft ? { draft: r.draft } : {}),
          ...(r.steps_seen > 0 ? { stepsSeen: r.steps_seen } : {}),
          ...(r.side_help > 0 ? { sideHelp: r.side_help } : {}),
          ...(r.reply ? { reply: ReplySchema.parse(JSON.parse(r.reply)) } : {}),
          ...(r.verdict ? { verdict: VerdictSchema.parse(r.verdict) } : {}),
          ...(r.misconception ? { misconception: r.misconception } : {}),
          ...(r.grade_evidence
            ? { evidence: GradeEvidenceSchema.parse(JSON.parse(r.grade_evidence)) }
            : {}),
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

  posture(session: string): SessionPosture | undefined {
    return this.db
      .query<{ posture: SessionPosture }, [string]>("SELECT posture FROM sessions WHERE id = ?")
      .get(session)?.posture;
  }

  trackState(session: string, runnableLanguages?: RunLanguage[]): Result<TrackState> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("trackState", `session ${session} has no Track`);
    const topic = this.db
      .query<{ topic: string }, [string]>("SELECT topic FROM tracks WHERE id = ?")
      .get(track)?.topic;
    const rows = this.turnRows(track);
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const completed = this.trackCompleted(track);
    const phase = phaseOf(plan, rows, target, completed);
    const sources = this.trackSources(track);
    const concepts = trackConceptsOf(plan, rows, target);
    const rawFocus = this.rawFocusConcept(track);
    const focused =
      rawFocus !== undefined &&
      concepts.some((c) => c.id === rawFocus && (c.level < target || c.provisional !== undefined))
        ? rawFocus
        : undefined;
    const prefs = this.preferences(track);
    const anchors = this.anchors();
    const notes = this.pendingNotes(session);
    const lesson = lessonRows(rows);
    const last = lesson.at(-1);
    const hasOpenCheck =
      last !== undefined &&
      last.status === "active" &&
      last.turnKind === "check" &&
      last.question?.kind === "free" &&
      last.reply?.kind === "text" &&
      last.verdict === undefined;
    const retestDue = retestAfterGrade(plan, rows, target, completed);

    const guidance = planTurnGuidance({
      phase,
      targetLevel: target,
      plan,
      concepts,
      ...(focused ? { focusConcept: focused } : {}),
      recent: lesson.slice(-12).map((r) => ({
        concept: rowConcept(r),
        targetLevel: r.question?.targetLevel ?? 0,
        ...(r.verdict ? { verdict: r.verdict } : {}),
        explained: (r.explain ?? "").length > 0,
        isPureTeach: r.turnKind === "teach",
      })),
      preferences: prefs,
      anchors,
      pendingNotes: notes,
      hasOpenCheck,
      retestDue,
    });

    return ok({
      track,
      topic: topic ?? track,
      posture: this.posture(session) ?? "teach",
      targetLevel: target,
      phase,
      placement: {
        asked: lesson.filter((r) => r.phase === "placement").length,
        length: plan.length === 0 ? 0 : placementLength(plan.length),
      },
      final: finalOf(plan, rows, target, completed),
      concepts,
      explainAllowed: explainAllowed(plan, rows, target, completed),
      turns: rows.length,
      owed: phase !== "done" && turnOwed(rows),
      endsIfCorrect: endsIfCorrect(plan, rows, target, completed),
      ...(retestDue ? { retestAfterGrade: true } : {}),
      ...(focused ? { focusConcept: focused } : {}),
      ...(runnableLanguages && runnableLanguages.length > 2 ? { runnableLanguages } : {}),
      weakest: weakestOf(plan, rows),
      ...(sources.length > 0 ? { sources } : {}),
      ...(prefs.length > 0 ? { preferences: prefs } : {}),
      ...(anchors.length > 0 ? { anchors } : {}),
      ...(notes.length > 0 ? { pendingNotes: notes } : {}),
      guidance,
      exchanges: lesson.slice(-TRACK_STATE_EXCHANGES).map((r) => exchangeOf(r, rows)),
    });
  }

  private levelsNow(track: string): ConceptLevel[] {
    return levelsOf(this.turnPlan(track), this.turnRows(track), this.targetLevel(track));
  }

  skillMap(track: string, nowMs = this.clock()): SkillMap {
    const rows = this.turnRows(track);
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const completed = this.trackCompleted(track);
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
      phase: phaseOf(plan, rows, target, completed),
      overall: overallOf(levels, target),
      ...(focusConcept ? { focusConcept } : {}),
      concepts: levels.map((l) => {
        const on = rows.filter((r) => rowConcept(r) === l.id);
        return {
          ...l,
          due: due.filter((c) => c.question.concept === l.id).length,
          misconceptions: [...new Set(on.flatMap((r) => r.misconception ?? []))],
        };
      }),
    };
  }

  private settleCard(track: string, rows: TurnRow[], n: number, now: number): void {
    const row = rows.find((r) => r.n === n);
    if (row?.verdict === undefined || row.question === undefined) return;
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
    const completed = this.trackCompleted(track);
    const sources = this.trackSources(track);
    const notes = this.pendingNotes(session);
    const reason = refuseTurn(plan, rows, target, turn, runTests, sources, completed, notes);
    if (reason !== undefined)
      return refuse("tutorTurn", reason, [
        { method: "tutorTurn", description: "send a corrected turn" },
      ]);

    const action = turn.replyAction ?? (turn.grade !== undefined ? "grade" : undefined);
    const last = lessonRows(rows).at(-1);
    const before = levelsOf(plan, rows, target);
    const now = this.clock();
    const conceptId = (key: string) => `${track}/${key}`;

    this.db.transaction(() => {
      if (turn.savePreference) {
        const scope = turn.savePreference.scope === "global" ? "global" : track;
        this.savePreference(scope, turn.savePreference.rule);
      }
      if (turn.saveAnchor) {
        this.saveAnchor(turn.saveAnchor.domain, turn.saveAnchor.summary);
      }
      this.ackSessionNotes(session, turn.ackNotes);

      for (const p of turn.plan ?? []) {
        this.db
          .query("INSERT INTO concepts (id, track_id, label) VALUES (?, ?, ?)")
          .run(conceptId(p.id), track, p.label);
      }
      for (const p of turn.plan ?? []) {
        for (const dep of p.dependsOn ?? []) {
          this.db
            .query(
              "INSERT OR IGNORE INTO concept_edges (track_id, from_key, to_key, kind) VALUES (?, ?, ?, 'depends_on')",
            )
            .run(track, p.id, dep);
        }
      }

      // Case 1: In-place clarification on an open free question — keep the open check open!
      if (action === "clarify" && last && last.reply?.kind === "text") {
        this.db
          .query(
            `INSERT INTO turn_clarifications (track_id, turn_n, question, answer, picture, created_ms)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            track,
            last.n,
            last.reply.text,
            turn.explain ?? "",
            turn.explainPicture ? JSON.stringify(turn.explainPicture) : null,
            now,
          );
        this.db
          .query(
            `INSERT INTO turn_side_help (track_id, turn_n, count) VALUES (?, ?, 1)
             ON CONFLICT(track_id, turn_n) DO UPDATE SET count = count + 1`,
          )
          .run(track, last.n);
        this.db
          .query("UPDATE turns SET reply = NULL, replied_ms = NULL WHERE track_id = ? AND n = ?")
          .run(track, last.n);
        return;
      }

      // Case 2: Non-penalizing pivot away from an unattempted open free check.
      if (action === "pivot" && last) {
        this.db
          .query("UPDATE turns SET status = 'dismissed' WHERE track_id = ? AND n = ?")
          .run(track, last.n);
      }

      // Case 3: Normal grade on the open free check.
      const rowsAfterReply =
        action === "pivot" && last
          ? rows.map((r) => (r === last ? { ...r, status: "dismissed" as const } : r))
          : withGrade(rows, turn.grade?.verdict);
      if (turn.grade && last) {
        this.db
          .query(
            "UPDATE turns SET verdict = ?, misconception = ?, grade_evidence = ? WHERE track_id = ? AND n = ?",
          )
          .run(
            turn.grade.verdict,
            turn.grade.misconception ?? null,
            turn.grade.evidence ? JSON.stringify(turn.grade.evidence) : null,
            track,
            last.n,
          );
        this.settleCard(track, rowsAfterReply, last.n, now);
      }

      if (turn.completeCourse === true) {
        if (last && last.phase === "capstone" && last.verdict === undefined && !turn.grade) {
          this.db
            .query("UPDATE turns SET status = 'dismissed' WHERE track_id = ? AND n = ?")
            .run(track, last.n);
        }
        this.db.query("UPDATE tracks SET completed_ms = ? WHERE id = ?").run(now, track);
        if (turn.explain || turn.explainPicture) {
          const fullPlan = turn.plan ?? plan;
          const concept = turn.explainConcept ?? fullPlan[0]?.id ?? "overview";
          this.db
            .query(
              `INSERT INTO turns (track_id, n, session_id, phase, turn_kind, concept_id, plan, question, explain, explain_concept, explain_picture, asked_ms)
               VALUES (?, ?, ?, 'capstone', 'closing', ?, ?, 'null', ?, ?, ?, ?)`,
            )
            .run(
              track,
              turn.turn,
              session,
              conceptId(concept),
              turn.plan ? JSON.stringify(turn.plan) : null,
              turn.explain ?? null,
              turn.explainConcept ?? null,
              turn.explainPicture ? JSON.stringify(turn.explainPicture) : null,
              now,
            );
        }
        return;
      }

      const fullPlan = turn.plan ?? plan;
      const phase = phaseOf(fullPlan, rowsAfterReply, target, completed);
      const q = turn.question;
      if (q === undefined) {
        if (phase === "done") {
          this.db.query("UPDATE tracks SET completed_ms = ? WHERE id = ?").run(now, track);
          if (turn.explain || turn.explainPicture) {
            const concept = turn.explainConcept ?? last?.concept ?? fullPlan[0]?.id ?? "overview";
            const closePhase = last?.phase === "final" ? "final" : "capstone";
            this.db
              .query(
                `INSERT INTO turns (track_id, n, session_id, phase, turn_kind, concept_id, plan, question, explain, explain_concept, explain_picture, asked_ms)
                 VALUES (?, ?, ?, ?, 'closing', ?, ?, 'null', ?, ?, ?, ?)`,
              )
              .run(
                track,
                turn.turn,
                session,
                closePhase,
                conceptId(concept),
                turn.plan ? JSON.stringify(turn.plan) : null,
                turn.explain ?? null,
                turn.explainConcept ?? null,
                turn.explainPicture ? JSON.stringify(turn.explainPicture) : null,
                now,
              );
          }
          return;
        }
        if (phase === "teach" && turn.grade) {
          const card = retestCardAfterGrade(fullPlan, this.turnRows(track), target, completed);
          if (card) {
            this.askAgain(track, session, turn.turn, card.n, "teach", now);
            return;
          }
        }
        // Pure Teach / Calibration turn (no forced quiz question!).
        if (turn.explain) {
          const concept = turn.explainConcept ?? fullPlan[0]?.id;
          if (concept !== undefined && phase === "teach") {
            this.db
              .query(
                `INSERT INTO turns (track_id, n, session_id, phase, turn_kind, concept_id, plan, question, explain, explain_concept, explain_picture, asked_ms)
                 VALUES (?, ?, ?, ?, 'teach', ?, ?, 'null', ?, ?, ?, ?)`,
              )
              .run(
                track,
                turn.turn,
                session,
                phase,
                conceptId(concept),
                turn.plan ? JSON.stringify(turn.plan) : null,
                turn.explain,
                turn.explainConcept ?? concept,
                turn.explainPicture ? JSON.stringify(turn.explainPicture) : null,
                now,
              );
          }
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
          `INSERT INTO turns (track_id, n, session_id, phase, turn_kind, concept_id, plan, question, explain, explain_concept, explain_picture, asked_ms)
           VALUES (?, ?, ?, ?, 'check', ?, ?, ?, ?, ?, ?, ?)`,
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
          turn.explain ? (turn.explainConcept ?? null) : null,
          turn.explainPicture ? JSON.stringify(turn.explainPicture) : null,
          now,
        );
    })();
    return ok({ turn: turn.turn, changes: levelChanges(before, this.levelsNow(track)) });
  }

  recordReply(
    session: string,
    { turn, ...answer }: AnswerParams,
    runTests: RunTests,
  ): Result<
    | { recorded: false; queued?: true; side?: true; turn?: number }
    | { recorded: true; verdict?: Verdict; changes: LevelChange[] }
  > {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("answer", `session ${session} has no Track`);
    const rows = this.turnRows(track);
    const last = lessonRows(rows).at(-1);
    if (last === undefined || turnOwed(rows)) {
      if (answer.kind === "text" && answer.text.trim().length > 0) {
        this.queueSessionNote(session, answer.text);
        return ok({ recorded: false, queued: true });
      }
      return ok({ recorded: false });
    }
    if (turn !== last.n) return refuse("answer", "the open question is not the one on your screen");
    const plan = this.turnPlan(track);
    const target = this.targetLevel(track);
    const completed = this.trackCompleted(track);
    const before = levelsOf(plan, rows, target);
    let reply: Reply;
    if (answer.kind === "code") {
      const task = last.question?.code;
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
    // Natural question/steering while an MCQ or CodeBox is open: answer in place without closing it!
    if (graded.side) {
      this.db
        .query(
          `INSERT INTO turn_side_help (track_id, turn_n, count) VALUES (?, ?, 1)
           ON CONFLICT(track_id, turn_n) DO UPDATE SET count = count + 1`,
        )
        .run(track, last.n);
      return ok({ recorded: false, side: true, turn: last.n });
    }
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
      if (phaseOf(plan, replied, target, completed) === "done") {
        this.db.query("UPDATE tracks SET completed_ms = ? WHERE id = ?").run(now, track);
        return;
      }
      const card = retestCard(plan, replied, target, completed);
      if (card) this.askAgain(track, session, rows.length + 1, card.n, "teach", now);
    })();
    const changes = levelChanges(before, this.levelsNow(track));
    return ok({
      recorded: true,
      ...(verdict ? { verdict } : {}),
      changes,
    });
  }

  saveDraft(session: string, { turn, code }: SaveDraftParams): Result<{ turn: number }> {
    const track = this.trackOfSession(session);
    if (track === null) return refuse("saveDraft", `session ${session} has no Track`);
    const last = lessonRows(this.turnRows(track)).at(-1);
    if (last?.n !== turn || last.reply !== undefined)
      return refuse("saveDraft", `question ${turn} is not the open question`);
    if (last.question?.code === undefined)
      return refuse("saveDraft", `question ${turn} is not a code question`);
    this.db
      .query("UPDATE turns SET draft = ? WHERE track_id = ? AND n = ?")
      .run(code ?? null, track, turn);
    return ok({ turn });
  }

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

  openQuestion(session: string, turn: number): Question | undefined {
    const track = this.trackOfSession(session);
    if (track === null) return undefined;
    const last = lessonRows(this.turnRows(track)).at(-1);
    return last?.n === turn && last.reply === undefined && last.status === "active"
      ? last.question
      : undefined;
  }

  turnQuestion(track: string, n: number): Question | undefined {
    const row = this.db
      .query<{ question: string }, [string, number]>(
        "SELECT question FROM turns WHERE track_id = ? AND n = ?",
      )
      .get(track, n);
    if (!row || row.question === "null") return undefined;
    return QuestionSchema.parse(JSON.parse(row.question));
  }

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
         WHERE t.due_ms IS NOT NULL AND t.due_ms <= ? AND t.question != 'null' AND t.status = 'active'
         ORDER BY t.due_ms, t.track_id, t.n`,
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

  reviewCard(session: string, p: ReviewCardParams, runTests: RunTests): Result<ReviewCardResult> {
    const rows = this.turnRows(p.track);
    const card = rows.find((r) => r.n === p.card);
    if (card?.dueMs === undefined || card.question === undefined)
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
      if (verdict !== "correct") {
        this.db.query("UPDATE tracks SET completed_ms = NULL WHERE id = ?").run(p.track);
      }
    })();
    return ok({
      verdict,
      changes: levelChanges(before, this.levelsNow(p.track)),
      ...(reply.kind === "code" ? { run: reply.run } : {}),
    });
  }
}

const TRACK_STATE_EXCHANGES = 40;

function exchangeOf(r: TurnRow, rows: TurnRow[]): Exchange {
  return {
    turn: r.n,
    phase: r.phase,
    turnKind: r.turnKind,
    ...(r.status !== "active" ? { status: r.status } : {}),
    concept: r.concept,
    ...(r.retestOf !== undefined ? { retestOf: r.retestOf } : {}),
    ...(r.question ? { question: r.question } : {}),
    ...(r.explain ? { explain: r.explain } : {}),
    ...(r.explainPicture ? { explainPicture: r.explainPicture } : {}),
    ...(r.clarifications && r.clarifications.length > 0
      ? { clarifications: r.clarifications }
      : {}),
    ...(r.draft ? { draft: r.draft } : {}),
    ...(r.stepsSeen ? { stepsSeen: r.stepsSeen } : {}),
    ...(r.question?.steps && !r.reply ? { stepsAllowed: stepsAllowed(rows, r) } : {}),
    ...(r.reply ? { reply: r.reply } : {}),
    ...(r.verdict ? { verdict: r.verdict } : {}),
    ...(r.misconception ? { misconception: r.misconception } : {}),
    ...(r.evidence ? { evidence: r.evidence } : {}),
  };
}

import { verifyQuotedEvidence } from "@tuitor/orchestrator";
import { refusePicture } from "@tuitor/picture";
import type {
  Clarification,
  CodeSnippet,
  CodeTask,
  ConceptLevel,
  FsrsGrade,
  GradeEvidence,
  LevelChange,
  LoopPhase,
  Picture,
  PlanEntry,
  Question,
  QuestionForm,
  Reply,
  RowPhase,
  SourceRef,
  TestRun,
  TrackConcept,
  TrackSource,
  TurnKind,
  TurnStatus,
  TutorTurn,
  Verdict,
  WeakArea,
} from "@tuitor/schemas";

// The academic rules & state-write preconditions (ADR-0005, ADR-0032, Spec 20) as pure functions
// over a Track's turn rows. Nothing derived is stored apart: phase, Checks, mechanical assisted/
// prompted flags, computed Levels 0–5, and FSRS card selection all come deterministically from rows.
// Soft teaching strategy lives separately in @tuitor/orchestrator.

export type TurnRow = {
  n: number;
  phase: RowPhase;
  turnKind?: TurnKind;
  status?: TurnStatus;
  concept?: string;
  question?: Question;
  explain?: string;
  explainConcept?: string;
  explainPicture?: Picture;
  clarifications?: Clarification[];
  // On an open code question: the learner's code, kept when they quit.
  draft?: string;
  // How many steps of the question's solution the learner opened before they replied.
  stepsSeen?: number;
  // How many side clarifications the learner asked while this turn was open (marks Check prompted).
  sideHelp?: number;
  reply?: Reply;
  verdict?: Verdict;
  misconception?: string;
  evidence?: GradeEvidence;
  // The card (its turn) this row asked again.
  retestOf?: number;
  // Set on a card: when it is due next (`cardsOf` says which cards still come back).
  dueMs?: number;
};

// A row that is a card (always has a Question and a dueMs timestamp).
export type Card = TurnRow & { question: Question; dueMs: number };

// A Check: one graded answer, with `prompted` true when the tutor explained this Concept (via a
// pure teach turn or `explain`), or the learner said "just tell me", opened a solution step, or
// asked a side clarification on it since the previous Check on it.
export type Check = {
  n: number;
  concept: string;
  targetLevel: number;
  form: Question["form"];
  verdict: Verdict;
  phase: RowPhase;
  prompted: boolean;
  repeat: boolean;
  drop: boolean;
};

export const MIN_PLACEMENT = 3;
export const MAX_PLACEMENT = 5;
// A Concept keeps this many right cards (#12), next to every card the learner ever missed.
const CARDS_PER_CONCEPT = 2;

// The app asks a card again in the lesson after this many graded teach questions.
export const RETEST_EVERY = 5;

// How many steps of one solution can have a picture: the learner waits while the tutor writes them.
const MAX_STEP_PICTURES = 2;

// A card's FSRS grade from a verdict (ADR-0037). "Partial" counts as wrong everywhere:
// FSRS takes "hard" as a right answer and pushes intervals out far too early.
export const CARD_GRADE: Record<Verdict, FsrsGrade> = {
  correct: "good",
  partial: "again",
  wrong: "again",
};

export function placementLength(planSize: number): number {
  return Math.min(MAX_PLACEMENT, Math.max(MIN_PLACEMENT, planSize));
}

export function rowConcept(r: TurnRow): string {
  return r.question?.concept ?? r.concept ?? "";
}

// The lesson is every row except offline reviews.
export function lessonRows(rows: TurnRow[]): TurnRow[] {
  return rows.filter((r) => r.phase !== "review");
}

// The rows with the learner's last lesson answer graded `verdict` (a model turn's grade, applied
// before the turn is checked).
export function withGrade(rows: TurnRow[], verdict: Verdict | undefined): TurnRow[] {
  const last = lessonRows(rows).at(-1);
  if (verdict === undefined || last === undefined) return rows;
  return rows.map((r) => (r === last ? { ...r, verdict } : r));
}

// Legacy final-test run (for tracks that already have legacy `final` rows).
function finalRun(rows: TurnRow[]): TurnRow[] {
  const lesson = lessonRows(rows).filter((r) => r.turnKind !== "closing");
  let start = lesson.length;
  for (; start > 0; start--) {
    const r = lesson[start - 1];
    if (r === undefined || r.phase !== "final" || r.question === undefined) break;
    if (r.verdict !== undefined && r.verdict !== "correct") break;
  }
  return lesson.slice(start);
}

export function finalLeft(plan: PlanEntry[], rows: TurnRow[]): string[] {
  const asked = new Set(finalRun(rows).map(rowConcept));
  return plan.map((p) => p.id).filter((id) => !asked.has(id));
}

// Explicit learner wrap-up request allowing early course exit during capstone without a test.
const FINISH_REQUEST =
  /\b(i'?m done|we'?re done|done with (this|the) course|finish( the course)?|wrap up|end (the )?course|skip( the)? capstone|stop here)\b|^\/?(done|finish|skip)\s*[.!]?$/i;

export function isFinishRequest(text: string): boolean {
  return FINISH_REQUEST.test(text.trim());
}

export function learnerRequestedFinish(
  rows: TurnRow[],
  pendingNotes: readonly string[] = [],
): boolean {
  if (pendingNotes.some(isFinishRequest)) return true;
  const last = lessonRows(rows).at(-1);
  if (
    last?.phase === "capstone" &&
    last.reply?.kind === "text" &&
    isFinishRequest(last.reply.text)
  ) {
    return true;
  }
  return false;
}

// start (no plan) -> teach (no forced 3-5 MCQ placement test!) -> capstone (one unassisted
// synthesis check once every concept hits target level) -> done (capstone check passed, legacy
// final passed, or learner explicitly requested wrap-up).
// Always checks live levels FIRST so `--mastery` or a missed review card reopens a finished course!
export function phaseOf(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  completed = false,
): LoopPhase {
  if (plan.length === 0) return "start";
  if (levelsOf(plan, rows, target).some((c) => c.level < target)) return "teach";
  if (completed) return "done";
  const run = finalRun(rows);
  if (run.length === plan.length + 1 && run.every((r) => r.verdict === "correct")) return "done";
  const lastDropN = checksOf(rows).findLast((c) => c.drop)?.n ?? 0;
  const capstonePassed = lessonRows(rows).some(
    (r) =>
      r.n > lastDropN &&
      r.phase === "capstone" &&
      r.turnKind !== "closing" &&
      r.question !== undefined &&
      (r.status ?? "active") === "active" &&
      r.verdict === "correct",
  );
  if (capstonePassed) return "done";
  if (run.length > 0) return "final";
  return "capstone";
}

export function finalOf(plan: PlanEntry[], rows: TurnRow[], target: number, completed = false) {
  const phase = phaseOf(plan, rows, target, completed);
  const inFinal = phase === "final";
  return {
    asked: inFinal ? finalRun(rows).length : 0,
    length: plan.length === 0 ? 0 : plan.length + 1,
    left: inFinal ? finalLeft(plan, rows) : [],
  };
}

// The tutor owes a turn when the lesson has no active turn yet, its last turn is a closing note
// (e.g. reopened via `--mastery` or a review miss), or its last turn has a reply (or was dismissed).
export function turnOwed(rows: TurnRow[]): boolean {
  const last = lessonRows(rows).at(-1);
  return (
    last === undefined ||
    last.turnKind === "closing" ||
    last.reply !== undefined ||
    last.status === "dismissed"
  );
}

function explained(r: TurnRow): boolean {
  return (r.explain ?? "").length > 0;
}

export function checksOf(rows: TurnRow[]): Check[] {
  const checks: Check[] = [];
  const promptedSince = new Map<string, boolean>();
  let prevLessonRow: TurnRow | undefined;
  for (const r of rows) {
    if (r.status === "dismissed" || r.turnKind === "closing") continue;
    const c = rowConcept(r);
    // A pure Teach turn explains concept `c` directly — mechanically marks the next check on `c`
    // as assisted/prompted so echoing a fresh explanation cannot grant unprompted mastery.
    if (r.turnKind === "teach" || r.question === undefined) {
      if (explained(r)) {
        if (c) promptedSince.set(c, true);
        if (r.explainConcept) promptedSince.set(r.explainConcept, true);
      }
      if (r.phase !== "review") prevLessonRow = r;
      continue;
    }
    if (explained(r)) {
      if (c) promptedSince.set(c, true);
      if (r.explainConcept) promptedSince.set(r.explainConcept, true);
      // If `explain` accompanied feedback right after a missed/tellMe turn on another concept A
      // while pivoting to a check on B, count A as helped too.
      if (
        prevLessonRow !== undefined &&
        rowConcept(prevLessonRow) !== c &&
        (prevLessonRow.verdict === "wrong" ||
          prevLessonRow.verdict === "partial" ||
          prevLessonRow.reply?.kind === "tellMe")
      ) {
        const prevC = rowConcept(prevLessonRow);
        if (prevC) promptedSince.set(prevC, true);
      }
    }
    const helped =
      explained(r) || r.reply?.kind === "tellMe" || (r.stepsSeen ?? 0) > 0 || (r.sideHelp ?? 0) > 0;
    if (helped && c) promptedSince.set(c, true);
    if (r.phase !== "review") prevLessonRow = r;
    if (r.verdict === undefined) continue;
    checks.push({
      n: r.n,
      concept: c,
      targetLevel: r.question.targetLevel,
      form: r.question.form,
      verdict: r.verdict,
      phase: r.phase,
      prompted: promptedSince.get(c) === true,
      repeat: r.retestOf !== undefined,
      drop:
        r.verdict !== "correct" &&
        (r.phase === "final" || r.phase === "capstone" || r.retestOf !== undefined),
    });
    promptedSince.set(c, false);
  }
  return checks;
}

// Level 5 needs a correct Check at target 5 of each of these forms.
const LEVEL_5_FORMS = ["edge", "explain"] as const;

function formsLeft(checks: Check[]): QuestionForm[] {
  return LEVEL_5_FORMS.filter(
    (f) => !checks.some((c) => c.verdict === "correct" && c.targetLevel === 5 && c.form === f),
  );
}

// Ordinary mastery rule: level L needs 2+ correct Checks at target >= L, 1+ of them unprompted;
// level 5 also needs both LEVEL_5_FORMS. "Partial" counts as wrong.
function ruleLevel(checks: Check[]): number {
  const correct = checks.filter((c) => c.verdict === "correct");
  for (let level = 5; level >= 1; level--) {
    const atLevel = correct.filter((c) => c.targetLevel >= level);
    if (atLevel.length < 2 || !atLevel.some((c) => !c.prompted)) continue;
    if (level === 5 && formsLeft(atLevel).length > 0) continue;
    return level;
  }
  return 0;
}

// One Concept's computed level (0-5) plus optional provisional level (`3?`):
// - Only Checks since the last drop are evidence.
// - A repeat (re-test/review) can only lower a level.
// - A single unprompted correct check above the current solid level (e.g., calibration or Prove-It
//   check at target 3) grants provisional `3?` so teaching immediately skips basics, until a second
//   right check confirms solid `3` or a miss clears it.
export function levelOf(checks: Check[], target: number): { level: number; provisional?: number } {
  let level = 0;
  let evidence: Check[] = [];
  for (const c of checks) {
    if (c.drop) {
      level = Math.max(
        0,
        c.phase === "final" || c.phase === "capstone" ? Math.min(level - 1, target - 1) : level - 1,
      );
      evidence = [];
      continue;
    }
    if (c.repeat) continue;
    evidence.push(c);
    level = Math.max(level, ruleLevel(evidence));
  }
  // Provisional level from unprompted correct evidence: a right check at target L gives `L?`
  // immediately so teaching skips basics; a miss at target M caps provisional below M (clearing
  // any provisional >= M, while a miss on a harder level M > L keeps L? intact).
  let provisional = 0;
  let cap = 6;
  for (const c of evidence) {
    if (c.verdict === "correct") {
      if (!c.prompted && c.targetLevel < cap) {
        provisional = Math.max(provisional, c.targetLevel);
      }
    } else {
      cap = Math.min(cap, c.targetLevel);
      if (provisional >= c.targetLevel) provisional = 0;
    }
  }
  return provisional > level ? { level, provisional } : { level };
}

export function levelsOf(plan: PlanEntry[], rows: TurnRow[], target: number): ConceptLevel[] {
  const checks = checksOf(rows);
  return plan.map((p) => ({
    id: p.id,
    label: p.label,
    ...levelOf(
      checks.filter((c) => c.concept === p.id),
      target,
    ),
  }));
}

export function trackConceptsOf(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
): TrackConcept[] {
  const checks = checksOf(rows);
  return levelsOf(plan, rows, target).map((l) => {
    if (target !== 5 || l.level !== 4) return l;
    const on = checks.filter((c) => c.concept === l.id);
    const evidence = on.slice(on.findLastIndex((c) => c.drop) + 1).filter((c) => !c.repeat);
    return { ...l, formsLeft: formsLeft(evidence) };
  });
}

export function overallOf(levels: ConceptLevel[], target: number): number | undefined {
  if (levels.length === 0) return undefined;
  const sum = levels.reduce((total, c) => total + Math.min(c.level, target), 0);
  return sum / (target * levels.length);
}

export function levelText(c: { level: number; provisional?: number }): string {
  return c.provisional === undefined ? String(c.level) : `${c.provisional}?`;
}

export function levelChanges(before: ConceptLevel[], after: ConceptLevel[]): LevelChange[] {
  const was = new Map(before.map((c) => [c.id, levelText(c)]));
  return after.flatMap((a) => {
    const from = was.get(a.id) ?? "0";
    const to = levelText(a);
    return from === to ? [] : [{ concept: a.id, label: a.label, from, to }];
  });
}

// In the Teach-First open-ended engine, the tutor is free to explain any concept during teach
// (because `checksOf` mechanically marks any check right after an explanation as assisted,
// so mastery stays strictly honest without ever blocking helpful teaching). Capstone, legacy final,
// and done phases disallow teaching help.
export function explainAllowed(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  completed = false,
): string[] {
  const phase = phaseOf(plan, rows, target, completed);
  if (phase === "capstone" || phase === "final" || phase === "done") return [];
  return plan.map((p) => p.id);
}

export function stepsAllowed(rows: TurnRow[], open: TurnRow): number {
  if (open.question === undefined) return 0;
  const { concept, steps, modelAnswer } = open.question;
  if (steps === undefined || open.phase !== "teach" || open.retestOf !== undefined) return 0;
  const before = rows.findLast(
    (r) =>
      r.n < open.n &&
      r.question?.concept === concept &&
      r.question.steps !== undefined &&
      r.retestOf === undefined &&
      (r.verdict !== undefined || r.reply?.kind === "tellMe"),
  );
  const alone = (before?.question?.steps?.length ?? 0) - (before?.stepsSeen ?? 0);
  const part =
    before === undefined ? 1 : before.verdict === "correct" ? alone * 2 : Math.floor(alone / 2);
  const shown = Math.max(0, steps.length - Math.max(1, part));
  const answer = steps.findIndex((s) => givesAway(s.text, modelAnswer));
  return answer < 0 ? shown : Math.min(shown, answer);
}

function givesAway(text: string, answer: string): boolean {
  const chars = [...answer.replace(/\s+/g, "")].map((c) =>
    c.replace(/[\\^$.*+?()[\]{}|/]/, "\\$&"),
  );
  const result = `(?<![\\p{L}\\p{N}])${chars.join("\\s*")}`;
  return new RegExp(`${result}(?=[.;!?]?\\s*$|[.;!?]\\s)`, "iu").test(text);
}

// Whether a graded row makes a new card (#12): any unprompted check OR any missed check on a
// question the tutor asked (re-tests/reviews reschedule their original card instead).
export function makesCard(rows: TurnRow[], n: number): boolean {
  const row = rows.find((r) => r.n === n);
  if (
    row === undefined ||
    row.question === undefined ||
    row.status === "dismissed" ||
    row.retestOf !== undefined ||
    row.phase === "review"
  ) {
    return false;
  }
  const check = checksOf(rows).find((c) => c.n === n);
  if (check === undefined) return false;
  return !check.prompted || check.verdict !== "correct";
}

// The cards that come back in a re-test and in `tuitor review` (#12): for each Concept, the
// CARDS_PER_CONCEPT hardest right cards (newest first on tie), plus every card the learner ever missed.
export function cardsOf(rows: TurnRow[]): Card[] {
  const missed = new Set(
    rows
      .filter((r) => r.verdict !== undefined && r.verdict !== "correct")
      .map((r) => r.retestOf ?? r.n),
  );
  const kept = new Map<string, number>();
  return rows
    .filter(
      (r): r is Card =>
        r.dueMs !== undefined && r.question !== undefined && (r.status ?? "active") === "active",
    )
    .sort((a, b) => b.question.targetLevel - a.question.targetLevel || b.n - a.n)
    .filter((card) => {
      if (missed.has(card.n)) return true;
      const place = (kept.get(card.question.concept) ?? 0) + 1;
      kept.set(card.question.concept, place);
      return place <= CARDS_PER_CONCEPT;
    });
}

function pickRetestCard(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  allowFree: boolean,
  completed = false,
): Card | undefined {
  if (phaseOf(plan, rows, target, completed) !== "teach") return undefined;
  const lesson = lessonRows(rows);
  const last = lesson.at(-1);
  const eligible =
    last !== undefined &&
    last.question !== undefined &&
    (last.status ?? "active") === "active" &&
    (allowFree ? last.question.kind === "free" : last.question.kind !== "free") &&
    last.reply !== undefined &&
    last.reply.kind !== "tellMe" &&
    last.verdict !== undefined;
  if (!eligible || last.question === undefined) return undefined;
  const checkRows = lesson.filter(
    (r) => r.question !== undefined && (r.status ?? "active") === "active",
  );
  const after = Math.max(
    checkRows.findLastIndex((r) => r.retestOf !== undefined),
    checkRows.findLastIndex((r) => r.phase === "placement"),
  );
  if (checkRows.length - 1 - after < RETEST_EVERY) return undefined;
  const taught = new Set(
    lesson
      .filter(
        (r) =>
          r.phase === "teach" && r.retestOf === undefined && (r.status ?? "active") === "active",
      )
      .map(rowConcept),
  );
  taught.delete(last.question.concept);
  const cards = cardsOf(rows).filter((c) => taught.has(c.question.concept));
  const lastVerdict = (card: Card) =>
    rows.findLast((r) => (r.n === card.n || r.retestOf === card.n) && r.verdict !== undefined)
      ?.verdict;
  const byDue = (a: Card, b: Card) => a.dueMs - b.dueMs;
  const missed = cards.filter((c) => lastVerdict(c) !== "correct").sort(byDue);
  if (missed[0] !== undefined) return missed[0];
  const lastCheck = (concept: string) =>
    rows.findLast((r) => rowConcept(r) === concept && r.verdict !== undefined)?.n ?? 0;
  const repeats = (card: Card) => rows.filter((r) => r.retestOf === card.n).length;
  return cards.sort(
    (a, b) =>
      lastCheck(a.question.concept) - lastCheck(b.question.concept) ||
      repeats(a) - repeats(b) ||
      b.question.targetLevel - a.question.targetLevel ||
      byDue(a, b),
  )[0];
}

export function retestCard(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  completed = false,
): Card | undefined {
  return pickRetestCard(plan, rows, target, false, completed);
}

export function retestCardAfterGrade(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  completed = false,
): Card | undefined {
  return pickRetestCard(plan, rows, target, true, completed);
}

export function retestAfterGrade(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  completed = false,
): boolean {
  const last = lessonRows(rows).at(-1);
  if (
    last?.reply?.kind !== "text" ||
    last.verdict !== undefined ||
    last.question?.kind !== "free" ||
    last.phase !== "teach"
  ) {
    return false;
  }
  if (endsIfCorrect(plan, rows, target, completed)) return false;
  return retestCardAfterGrade(plan, withGrade(rows, "correct"), target, completed) !== undefined;
}

export function weakestOf(plan: PlanEntry[], rows: TurnRow[]): WeakArea[] {
  return plan
    .map((p) => {
      const missed = rows.filter(
        (r) => rowConcept(r) === p.id && r.verdict !== undefined && r.verdict !== "correct",
      );
      const misconceptions = new Set(missed.flatMap((r) => r.misconception ?? []));
      return {
        id: p.id,
        label: p.label,
        misses: missed.length,
        misconceptions: [...misconceptions],
      };
    })
    .filter((w) => w.misses > 0)
    .sort((a, b) => b.misses - a.misses)
    .slice(0, 3);
}

export function endsIfCorrect(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  completed = false,
): boolean {
  const last = lessonRows(rows).at(-1);
  if (
    last?.reply?.kind !== "text" ||
    last.verdict !== undefined ||
    last.question?.kind !== "free"
  ) {
    return false;
  }
  return phaseOf(plan, withGrade(rows, "correct"), target, completed) === "done";
}

// Daemon's mechanical grade of a multiple-choice answer: exact option text, letter A-E, or 1-5.
// Anything else returns undefined (so natural learner questions on an MCQ are NOT rejected!).
export function gradeChoice(question: Question, text: string): Verdict | undefined {
  const options = (question.options ?? []).map((o) => o.trim().toLowerCase());
  const typed = text.trim().toLowerCase();
  const t = typed.replace(/[).]$/, "");
  let picked = options.indexOf(typed);
  if (picked < 0) picked = options.indexOf(t);
  if (picked < 0 && /^[a-e]$/.test(t)) picked = t.charCodeAt(0) - 97;
  else if (picked < 0 && /^[1-5]$/.test(t)) picked = Number(t) - 1;
  if (picked < 0 || picked >= options.length) return undefined;
  return picked === question.answerIndex ? "correct" : "wrong";
}

export function testSource(code: string, tests: string[]): string {
  const thunks = tests.map((t) => `function(){return (${t}\n)}`).join(",");
  return [
    `const __B=Boolean,__J=JSON.stringify,__S=String,__T=[${thunks}],__N=__T.length;`,
    code,
    ";(function(){var p=[],e=[];for(var i=0;i<__N;i++){try{p.push(__B(__T[i]()));e.push(null)}catch(x){p.push(false);e.push(x&&x.message?__S(x.name||'Error')+': '+__S(x.message):__S(x))}}return __J({p:p,e:e})})()",
  ].join("\n");
}

export function testRunOf(
  run: { ok: boolean; value?: string; error?: string; infraError?: boolean },
  count: number,
): TestRun {
  const failed = (error: string, infraError?: boolean): TestRun => ({
    passed: Array(count).fill(false),
    error,
    ...(infraError ? { infraError: true } : {}),
  });
  if (!run.ok) return failed(run.error ?? "the code did not run", run.infraError);
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.value ?? "");
  } catch {
    return failed("the tests did not finish");
  }
  const isBoolArray = (v: unknown): v is boolean[] =>
    Array.isArray(v) && v.length === count && v.every((p) => typeof p === "boolean");
  if (isBoolArray(parsed)) return { passed: parsed };
  if (typeof parsed !== "object" || parsed === null || !("p" in parsed))
    return failed("the tests did not finish");
  const { p, e } = parsed as { p: unknown; e?: unknown };
  if (!isBoolArray(p)) return failed("the tests did not finish");
  const errors =
    Array.isArray(e) && e.length === count && e.every((x) => x === null || typeof x === "string")
      ? (e as (string | null)[])
      : undefined;
  return errors?.some((x) => x !== null) ? { passed: p, errors } : { passed: p };
}

export type RunTests = (code: string, task: CodeTask) => TestRun;

export function gradeCode(run: TestRun): Verdict {
  const passed = run.passed.filter(Boolean).length;
  if (passed === run.passed.length) return "correct";
  return passed > 0 ? "partial" : "wrong";
}

// Classify a learner reply to the currently open turn:
// - Pure teach turn: always recorded as a learner message (no verdict).
// - "just tell me": closes the open check (wrong on a test/re-test; ungraded help request otherwise).
// - Submitted code: graded mechanically via tests.
// - Open MCQ + exact option pick: graded mechanically in 0ms.
// - Open MCQ or Code + natural typed text (NOT an option / NOT code): routed as `side: true` so the
//   tutor answers in place WITHOUT refusing the learner and WITHOUT closing the open check!
export function gradeReply(
  open: TurnRow,
  reply: Reply,
): { verdict?: Verdict; side?: true } | { refuse: string } {
  if (open.turnKind === "teach" || open.turnKind === "closing" || open.question === undefined) {
    return {};
  }
  const tested = open.phase === "final" || open.phase === "capstone" || open.retestOf !== undefined;
  if (reply.kind === "tellMe") return tested ? { verdict: "wrong" } : {};
  if (reply.kind === "code") return { verdict: gradeCode(reply.run) };
  // In capstone, an explicit wrap-up request records cleanly so the tutor can close the course.
  if (open.phase === "capstone" && reply.kind === "text" && isFinishRequest(reply.text)) {
    return {};
  }
  if (open.question.kind === "mcq") {
    const verdict = gradeChoice(open.question, reply.text);
    if (verdict !== undefined) return { verdict };
    if (tested) {
      return {
        refuse:
          'pick one of the options (a letter, a number or the option text), or say "just tell me"',
      };
    }
    return { side: true };
  }
  if (open.question.kind === "code") {
    if (tested) {
      return { refuse: 'submit your code from the editor, or say "just tell me"' };
    }
    return { side: true };
  }
  return {};
}

export const MAX_SOURCE_REF_LINES = 80;
const MAX_SNIPPET_CHARS = 4000;

export function materializeSnippet(
  ref: SourceRef,
  sources: readonly TrackSource[],
): { snippet: CodeSnippet } | { error: string } {
  if (sources.length === 0) {
    return { error: "sourceRef is only allowed when the course has attached source files" };
  }
  const src = sources.find((s) => s.path === ref.path);
  if (!src) {
    return {
      error: `sourceRef path "${ref.path}" is not in the course sources (available: ${sources.map((s) => s.path).join(", ")})`,
    };
  }
  const lines = src.content.replace(/\r\n/g, "\n").split("\n");
  if (ref.startLine > ref.endLine) {
    return {
      error: `sourceRef startLine (${ref.startLine}) must be <= endLine (${ref.endLine})`,
    };
  }
  if (ref.endLine > lines.length) {
    return {
      error: `sourceRef lines ${ref.startLine}..${ref.endLine} exceed "${ref.path}" (${lines.length} lines)`,
    };
  }
  if (ref.endLine - ref.startLine + 1 > MAX_SOURCE_REF_LINES) {
    return {
      error: `sourceRef selects ${ref.endLine - ref.startLine + 1} lines; at most ${MAX_SOURCE_REF_LINES} lines may be shown at once`,
    };
  }
  const outOfRange = (ref.highlightLines ?? []).find((l) => l < ref.startLine || l > ref.endLine);
  if (outOfRange !== undefined) {
    return {
      error: `sourceRef highlightLine ${outOfRange} is outside the selected lines (${ref.startLine}..${ref.endLine})`,
    };
  }
  const code = lines.slice(ref.startLine - 1, ref.endLine).join("\n");
  if (code.trim().length === 0) {
    return {
      error: `sourceRef ${ref.path}:${ref.startLine}..${ref.endLine} selects only blank lines`,
    };
  }
  if (code.length > MAX_SNIPPET_CHARS) {
    return {
      error: `sourceRef slice exceeds ${MAX_SNIPPET_CHARS} characters; pick a smaller line range`,
    };
  }
  return {
    snippet: {
      language: src.language,
      filename: src.path,
      startLine: ref.startLine,
      ...(ref.highlightLines?.length ? { highlightLines: ref.highlightLines } : {}),
      code,
    },
  };
}

// Check one model turn against hard Registrar integrity rules (Spec 20 Part 3 Layer B).
// Returns the refusal reason, or undefined when valid.
export function refuseTurn(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  turn: TutorTurn & { turn: number },
  runTests?: RunTests,
  sources: readonly TrackSource[] = [],
  completed = false,
  pendingNotes: readonly string[] = [],
): string | undefined {
  if (phaseOf(plan, rows, target, completed) === "done")
    return "the course is complete: there is no next turn";
  if (!turnOwed(rows)) return "the learner has not replied to the last turn yet";
  if (turn.turn !== rows.length + 1)
    return `this is turn ${rows.length + 1}, not ${turn.turn} (a stale or repeated turn)`;
  if (plan.length === 0 && turn.plan === undefined)
    return "the first turn must send the plan: 4 to 10 concepts";
  if (plan.length > 0 && turn.plan !== undefined) return "the plan is set on the first turn only";
  const fullPlan = turn.plan ?? plan;
  const ids = fullPlan.map((p) => p.id);
  const idSet = new Set(ids);
  if (idSet.size !== ids.length) return "the plan has the same concept id twice";
  for (const entry of turn.plan ?? []) {
    for (const dep of entry.dependsOn ?? []) {
      if (dep === entry.id) return `concept "${entry.id}" cannot depend on itself`;
      if (!idSet.has(dep))
        return `concept "${entry.id}" dependsOn "${dep}", which is not in the plan`;
    }
  }

  const last = lessonRows(rows).at(-1);
  const typedAnswer =
    (last?.status ?? "active") === "active" &&
    (last?.turnKind ?? "check") === "check" &&
    last?.reply?.kind === "text" &&
    last.question?.kind === "free" &&
    last.verdict === undefined;
  const action = turn.replyAction ?? (turn.grade !== undefined ? "grade" : undefined);
  const finishRequested = learnerRequestedFinish(rows, pendingNotes);
  const closingCapstoneByRequest =
    turn.completeCourse === true &&
    last?.phase === "capstone" &&
    last.verdict === undefined &&
    finishRequested;

  // Validate explainPicture even on clarify turns.
  if (turn.explainPicture !== undefined) {
    const reason = refusePicture(turn.explainPicture);
    if (reason !== undefined) return reason;
  }

  // Handle explicit in-place clarification on an open free question (keeps the question open!).
  if (action === "clarify") {
    if (!typedAnswer) {
      return "replyAction 'clarify' is only valid when answering a learner's question on an open free check";
    }
    if (last.phase === "final" || last.phase === "capstone" || last.retestOf !== undefined) {
      return "this is a test question: grade the learner's reply instead of clarify";
    }
    if (turn.grade !== undefined) {
      return "replyAction 'clarify' keeps the open check open: leave grade out";
    }
    if (turn.question !== undefined) {
      return "replyAction 'clarify' keeps the open check open: leave question out and answer in explain";
    }
    if ((turn.explain ?? "").trim().length === 0) {
      return "replyAction 'clarify' must answer the learner's question in explain";
    }
    return undefined;
  }

  // Handle explicit non-penalizing pivot away from an unattempted open free check.
  if (action === "pivot") {
    if (!typedAnswer) {
      return "replyAction 'pivot' is only valid when dismissing an ungraded open free check";
    }
    if (last.phase === "final" || last.phase === "capstone" || last.retestOf !== undefined) {
      return "cannot pivot away from a re-test, capstone, or final test question: grade the reply";
    }
    if (turn.grade !== undefined) {
      return "replyAction 'pivot' dismisses the open check without penalty: leave grade out";
    }
  } else if (turn.grade !== undefined) {
    if (last?.verdict !== undefined)
      return `the app already graded the last reply (${last.verdict}): send no grade`;
    if (!typedAnswer)
      return last?.question?.kind === "mcq"
        ? "do not grade a reply to a multiple-choice question; the app grades it"
        : last?.question?.kind === "code"
          ? "do not grade a reply to a code question; the app runs its tests"
          : "there is no typed answer to a free question to grade";
    // Rubric & quoted-evidence integrity check (Spec 20): when the check locked a rubric,
    // require evidence and verify in code that the quote matches the learner's actual reply.
    if (last.question?.rubric && last.question.rubric.length > 0) {
      if (turn.grade.evidence === undefined) {
        return "this check has a locked rubric: include grade.evidence (matched, missing, and a verbatim quote from the learner's reply)";
      }
      if (
        last.reply?.kind === "text" &&
        !verifyQuotedEvidence(last.reply.text, turn.grade.evidence.quote)
      ) {
        return `grade.evidence.quote (${JSON.stringify(turn.grade.evidence.quote)}) does not match words in the learner's reply: quote what the learner actually wrote`;
      }
    }
  } else if (typedAnswer && !closingCapstoneByRequest) {
    // #13 preserved: a typed reply to an open free check must NEVER be silently ignored.
    if (last.phase === "final" || last.phase === "capstone" || last.retestOf !== undefined) {
      return "grade the learner's reply: a test question is always graded (a reply that does not answer it is wrong)";
    }
    return "the learner's reply to the open check has no grade: send grade, set replyAction: 'clarify' to answer a question in place, or set replyAction: 'pivot' to move on";
  }

  const rowsAfterReply =
    (action === "pivot" || closingCapstoneByRequest) && last
      ? rows.map((r) => (r === last ? { ...r, status: "dismissed" as const } : r))
      : withGrade(rows, turn.grade?.verdict);
  const phase = phaseOf(fullPlan, rowsAfterReply, target, completed);

  // Explicit early completion in capstone is ONLY permitted when the learner asked to wrap up
  // (otherwise the course requires one unassisted synthesis capstone check).
  if (turn.completeCourse === true) {
    if (phase !== "capstone" && phase !== "done") {
      return "completeCourse is only allowed once all concepts reach target level (capstone phase)";
    }
    if (phase === "capstone" && !finishRequested) {
      return "cannot end the course without a capstone check unless the learner asks to wrap up: pose one unassisted synthesis question";
    }
    if (turn.question !== undefined) {
      return "completeCourse ends the course: leave question out";
    }
    return undefined;
  }

  const q = turn.question;
  if (phase === "done") {
    if (q !== undefined) return "your grade completes the course: leave question out";
    return undefined;
  }
  if (
    turn.grade !== undefined &&
    phase === "teach" &&
    retestCardAfterGrade(fullPlan, rowsAfterReply, target, completed) !== undefined
  ) {
    if (q !== undefined || (turn.explain ?? "").length > 0)
      return "a re-test is due after your grade: send only the grade, with no question and no explain";
    return undefined;
  }

  // Pure Teach / Calibration turn (no forced quiz question on every turn!).
  if (q === undefined) {
    if (phase === "final") {
      return "final test requires a question";
    }
    if (phase === "capstone") {
      return "capstone requires one unassisted synthesis question (no teaching)";
    }
    if ((turn.explain ?? "").trim().length === 0) {
      return "send either a question or a teaching explanation (explain + explainConcept)";
    }
    const concept = turn.explainConcept ?? fullPlan[0]?.id;
    if (concept === undefined || !idSet.has(concept)) {
      return `explainConcept "${turn.explainConcept ?? ""}" is not in the plan (${ids.join(", ")})`;
    }
    return undefined;
  }

  if (!idSet.has(q.concept))
    return `the question's concept "${q.concept}" is not in the plan (${ids.join(", ")})`;
  if (turn.explainConcept !== undefined && !idSet.has(turn.explainConcept))
    return `explainConcept "${turn.explainConcept}" is not in the plan (${ids.join(", ")})`;

  if (q.kind === "mcq") {
    const n = q.options?.length ?? 0;
    if (n < 3 || n > 5) return "a multiple-choice question needs 3 to 5 options";
    if (q.answerIndex === undefined || q.answerIndex >= n)
      return "a multiple-choice question needs answerIndex pointing at one of its options";
  } else if (q.options !== undefined || q.answerIndex !== undefined) {
    return `a ${q.kind} question has no options; use kind mcq for options`;
  }

  if (q.kind === "free" && (q.rubric === undefined || q.rubric.length < 2)) {
    return "a free question must lock 2 to 4 grading criteria in question.rubric before the learner answers";
  }

  if (q.kind !== "code" && q.code !== undefined)
    return "only a code question has code; use kind code";
  if (q.kind === "code") {
    if (q.code === undefined) return "a code question needs code: language, starter and tests";
    if (runTests === undefined) throw new Error("refuseTurn: a code question needs runTests");
    const task = q.code;
    const answer = runTests(q.modelAnswer, task);
    if (answer.infraError)
      return `cannot create a ${task.language} code question because its runner is unavailable: ${answer.error ?? "runner unavailable"} (use js/ts or a free/mcq question with snippet instead)`;
    if (answer.error !== undefined)
      return `your modelAnswer must pass every test, but it did not run: ${answer.error}`;
    const failing = task.tests
      .map((t, i) => {
        if (answer.passed[i] === true) return undefined;
        const err = answer.errors?.[i];
        return err ? `${t} (${err})` : t;
      })
      .filter((x): x is string => x !== undefined);
    if (failing.length > 0)
      return `your modelAnswer must pass every test; it fails: ${failing.join(" | ")}`;
    if (runTests(task.starter, task).passed.every(Boolean))
      return "the starter already passes every test: give a stub to complete or a version with a bug";
  }
  if (q.steps !== undefined) {
    if (q.kind !== "free") return `a ${q.kind} question has no steps; use kind free for steps`;
    if (phase !== "teach") return "a question has steps only in the teach phase: leave steps out";
    if (q.steps.filter((s) => s.picture !== undefined).length > MAX_STEP_PICTURES)
      return `at most ${MAX_STEP_PICTURES} steps can have a picture`;
  }
  if (q.sourceRef !== undefined) {
    const sliced = materializeSnippet(q.sourceRef, sources);
    if ("error" in sliced) return sliced.error;
  }
  if (q.snippet !== undefined) {
    const lineCount = q.snippet.code.replace(/\r\n/g, "\n").split("\n").length;
    const startLine = q.snippet.startLine ?? 1;
    const endLine = startLine + lineCount - 1;
    const outOfRange = (q.snippet.highlightLines ?? []).find((l) => l < startLine || l > endLine);
    if (outOfRange !== undefined)
      return `snippet highlightLine ${outOfRange} is outside the snippet lines (${startLine}..${endLine})`;
  }
  for (const picture of [q.picture, ...(q.steps ?? []).map((s) => s.picture)]) {
    const reason = picture && refusePicture(picture);
    if (reason !== undefined) return reason;
  }
  if (phase === "capstone") {
    if ((turn.explain ?? "").length > 0)
      return "no teaching during the capstone check: leave explain out";
  }
  if (phase === "final") {
    if ((turn.explain ?? "").length > 0)
      return "no teaching during the final test: leave explain out";
    const left = finalLeft(fullPlan, rowsAfterReply);
    if (left.length > 0 && !left.includes(q.concept))
      return `final test: ask about a concept it has not covered yet (${left.join(", ")})`;
    if (left.length === 0 && q.form !== "connect")
      return "final test: every concept is covered, so this is the integrative question: form connect, joining two or more concepts";
  }
  return undefined;
}

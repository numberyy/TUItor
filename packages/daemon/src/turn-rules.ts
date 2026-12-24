import { refusePicture } from "@tuitor/picture";
import type {
  CodeSnippet,
  CodeTask,
  ConceptLevel,
  FsrsGrade,
  LevelChange,
  LoopPhase,
  PlanEntry,
  Question,
  QuestionForm,
  Reply,
  RowPhase,
  SourceRef,
  TestRun,
  TrackConcept,
  TrackSource,
  TutorTurn,
  Verdict,
  WeakArea,
} from "@tuitor/schemas";

// The teaching rules of the Socratic loop (spec 12 §6.3–6.5) as pure functions over a Track's turn
// rows. Nothing here is stored: the phase, the Checks, whether a Check was prompted, the levels, the
// explain allowance, the final test and the re-test pick are all derived from the rows, so the rows
// stay the one source of truth. A row is a question asked: by the tutor, or again by the app from a
// card (a re-test in the lesson, or a review). Concept ids here are the short keys the model sees.

export type TurnRow = {
  n: number;
  phase: RowPhase;
  question: Question;
  explain?: string;
  // On an open code question: the learner's code, kept when they quit.
  draft?: string;
  // How many steps of the question's solution the learner opened before they replied.
  stepsSeen?: number;
  // How many `?` side clarifications the learner asked while this turn was open (marks Check prompted).
  sideHelp?: number;
  reply?: Reply;
  verdict?: Verdict;
  misconception?: string;
  // The card (its turn) this row asked again.
  retestOf?: number;
  // Set on a card: when it is due next (`cardsOf` says which cards still come back).
  dueMs?: number;
};

// A row that is a card.
export type Card = TurnRow & { dueMs: number };

// A Check: one graded answer, with `prompted` true when the tutor explained this Concept, or the
// learner said "just tell me" or opened a step of a solution on it, since the previous Check on it.
// `repeat` marks a card asked again
// (a re-test or a review): it can only lower a level. `drop` marks a miss that lowers the level: in the
// final test, or on a repeat.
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
// A Concept keeps this many cards, next to the ones the learner missed.
const CARDS_PER_CONCEPT = 2;

// The app asks a card again in the lesson after this many teach questions.
export const RETEST_EVERY = 5;

// How many steps of one solution can have a picture: the learner waits while the tutor writes them.
const MAX_STEP_PICTURES = 2;

// A card's FSRS grade from a verdict (spec 12 §6.5). "Partial" counts as wrong, as it does for the
// levels: FSRS takes "hard" as a right answer, and makes the card wait longer.
export const CARD_GRADE: Record<Verdict, FsrsGrade> = {
  correct: "good",
  partial: "again",
  wrong: "again",
};

// The placement test asks one question per Concept, 3 at least and 5 at most.
export function placementLength(planSize: number): number {
  return Math.min(MAX_PLACEMENT, Math.max(MIN_PLACEMENT, planSize));
}

// The lesson is every row but the reviews.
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

// The current final-test run: the trailing final rows of the lesson, after the last miss in them.
function finalRun(rows: TurnRow[]): TurnRow[] {
  const lesson = lessonRows(rows);
  let start = lesson.length;
  for (; start > 0; start--) {
    const r = lesson[start - 1];
    if (r === undefined || r.phase !== "final") break;
    if (r.verdict !== undefined && r.verdict !== "correct") break;
  }
  return lesson.slice(start);
}

// The Concepts the current final-test run has not asked about yet.
export function finalLeft(plan: PlanEntry[], rows: TurnRow[]): string[] {
  const asked = new Set(finalRun(rows).map((r) => r.question.concept));
  return plan.map((p) => p.id).filter((id) => !asked.has(id));
}

// start (no plan) → placement (3–5 questions) → teach (a Concept below the target) → final (every
// Concept at the target: one question per Concept, then one integrative question) → done (that run
// all correct). A miss moves the course back to the teach loop by lowering a level.
export function phaseOf(plan: PlanEntry[], rows: TurnRow[], target: number): LoopPhase {
  if (plan.length === 0) return "start";
  const placed = lessonRows(rows).filter(
    (r) => r.phase === "placement" && r.reply !== undefined,
  ).length;
  if (placed < placementLength(plan.length)) return "placement";
  if (levelsOf(plan, rows, target).some((c) => c.level < target)) return "teach";
  const run = finalRun(rows);
  const passed = run.length === plan.length + 1 && run.every((r) => r.verdict === "correct");
  return passed ? "done" : "final";
}

// The final test as trackState shows it: how many questions the current run asked, of how many, and
// the Concepts it has not asked about yet.
export function finalOf(plan: PlanEntry[], rows: TurnRow[], target: number) {
  const inFinal = phaseOf(plan, rows, target) === "final";
  return {
    asked: inFinal ? finalRun(rows).length : 0,
    length: plan.length === 0 ? 0 : plan.length + 1,
    left: inFinal ? finalLeft(plan, rows) : [],
  };
}

// The tutor owes a turn when the lesson has no question yet, or its last question has a reply.
export function turnOwed(rows: TurnRow[]): boolean {
  const last = lessonRows(rows).at(-1);
  return last === undefined || last.reply !== undefined;
}

function explained(r: TurnRow): boolean {
  return (r.explain ?? "").length > 0;
}

export function checksOf(rows: TurnRow[]): Check[] {
  const checks: Check[] = [];
  const promptedSince = new Map<string, boolean>();
  for (const r of rows) {
    const c = r.question.concept;
    const helped =
      explained(r) || r.reply?.kind === "tellMe" || (r.stepsSeen ?? 0) > 0 || (r.sideHelp ?? 0) > 0;
    if (helped) promptedSince.set(c, true);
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
      drop: r.verdict !== "correct" && (r.phase === "final" || r.retestOf !== undefined),
    });
    promptedSince.set(c, false);
  }
  return checks;
}

// Level 5 needs a correct Check at target 5 of each of these forms.
const LEVEL_5_FORMS = ["edge", "explain"] as const;

// The level 5 forms that none of these Checks answers correctly at target 5.
function formsLeft(checks: Check[]): QuestionForm[] {
  return LEVEL_5_FORMS.filter(
    (f) => !checks.some((c) => c.verdict === "correct" && c.targetLevel === 5 && c.form === f),
  );
}

// The level the ordinary rule gives: level L needs 2+ correct Checks at target ≥ L, 1+ of them
// unprompted; level 5 also needs the LEVEL_5_FORMS. "Partial" counts as wrong.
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

// One Concept's level from its Checks (in turn order). Only the Checks since the last drop are
// evidence: a missed re-test or review lowers the level by 1, a final-test miss puts it one below the
// target (back to the teach loop). A right re-test or review is not evidence: the card was answered
// before, so a repeat can only lower a level. A correct placement answer gives a provisional level,
// capped below the lowest wrong placement answer. It shows until the ordinary rule reaches it (the
// placement answer and one more correct Check at that target or higher) or a later Check misses.
export function levelOf(checks: Check[], target: number): { level: number; provisional?: number } {
  let level = 0;
  let evidence: Check[] = [];
  for (const c of checks) {
    if (c.drop) {
      level = Math.max(0, c.phase === "final" ? Math.min(level - 1, target - 1) : level - 1);
      evidence = [];
      continue;
    }
    if (c.repeat) continue;
    evidence.push(c);
    level = Math.max(level, ruleLevel(evidence));
  }
  const placement = checks.filter((c) => c.phase === "placement");
  const cap = Math.min(
    6,
    ...placement.filter((c) => c.verdict !== "correct").map((c) => c.targetLevel),
  );
  const placed = Math.max(
    0,
    ...placement
      .filter((c) => c.verdict === "correct" && c.targetLevel < cap)
      .map((c) => c.targetLevel),
  );
  const missedSince = checks.some((c) => c.phase !== "placement" && c.verdict !== "correct");
  return placed > level && !missedSince ? { level, provisional: placed } : { level };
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

// The Concepts as the tutor sees them. At target 5 a Concept at level 4 also gets the forms that
// level 5 still needs, from its Checks since the last drop, less the repeats (the evidence in
// levelOf): the tutor sees only the last exchanges, so it cannot count them itself.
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

// How far the levels are toward the target, 0–1: each Concept counts up to the target. Undefined
// with no plan yet.
export function overallOf(levels: ConceptLevel[], target: number): number | undefined {
  if (levels.length === 0) return undefined;
  const sum = levels.reduce((total, c) => total + Math.min(c.level, target), 0);
  return sum / (target * levels.length);
}

export function levelText(c: { level: number; provisional?: number }): string {
  return c.provisional === undefined ? String(c.level) : `${c.provisional}?`;
}

// What one write changed on the skill map: the levels before and after it, by Concept. A Concept new in
// `after` is compared with level 0, so a fresh plan changes nothing.
export function levelChanges(before: ConceptLevel[], after: ConceptLevel[]): LevelChange[] {
  const was = new Map(before.map((c) => [c.id, levelText(c)]));
  return after.flatMap((a) => {
    const from = was.get(a.id) ?? "0";
    const to = levelText(a);
    return from === to ? [] : [{ concept: a.id, label: a.label, from, to }];
  });
}

// The Concepts the next turn may teach directly (spec 12 §6.3), teach phase only: the learner said
// "just tell me" on it, or sent a message to a question that the app grades; or 2 misses on it since
// its last correct answer; or it is new material (level 0–1, provisional level included, and never
// explained).
export function explainAllowed(plan: PlanEntry[], rows: TurnRow[], target: number): string[] {
  if (phaseOf(plan, rows, target) !== "teach") return [];
  // A provisional placement level counts here: a learner who showed level 2 in placement is not
  // meeting the Concept for the first time.
  const levels = new Map(levelsOf(plan, rows, target).map((l) => [l.id, l.provisional ?? l.level]));
  const lesson = lessonRows(rows);
  const last = lesson.at(-1);
  const message =
    last?.reply?.kind === "text" && last.question.kind !== "free" && last.verdict === undefined;
  const asked = message || last?.reply?.kind === "tellMe" ? last?.question.concept : undefined;
  return plan
    .map((p) => p.id)
    .filter((id) => {
      if (id === asked) return true;
      const on = lesson.filter((r) => r.question.concept === id);
      const sinceCorrect = on.slice(on.findLastIndex((r) => r.verdict === "correct") + 1);
      if (sinceCorrect.filter((r) => r.verdict !== undefined).length >= 2) return true;
      return (levels.get(id) ?? 0) <= 1 && !on.some(explained);
    });
}

// How many steps of its solution the learner can open on the open question `open`. They do the last
// step alone at first. A right answer doubles the part they do on the next solution in steps on that
// Concept; a miss, or "just tell me", halves it. A step that gives the answer away stays closed, and
// the steps after it. Only the teach loop opens steps: a re-test opens none.
export function stepsAllowed(rows: TurnRow[], open: TurnRow): number {
  const { concept, steps, modelAnswer } = open.question;
  if (steps === undefined || open.phase !== "teach" || open.retestOf !== undefined) return 0;
  const before = rows.findLast(
    (r) =>
      r.n < open.n &&
      r.question.concept === concept &&
      r.question.steps !== undefined &&
      r.retestOf === undefined &&
      (r.verdict !== undefined || r.reply?.kind === "tellMe"),
  );
  const alone = (before?.question.steps?.length ?? 0) - (before?.stepsSeen ?? 0);
  const part =
    before === undefined ? 1 : before.verdict === "correct" ? alone * 2 : Math.floor(alone / 2);
  const shown = Math.max(0, steps.length - Math.max(1, part));
  const answer = steps.findIndex((s) => givesAway(s.text, modelAnswer));
  return answer < 0 ? shown : Math.min(shown, answer);
}

// Whether a sentence of `text` ends with `answer`, with any spaces and any case: "Swap them: [2,3]."
// gives "[2, 3]" away, but "2 + 5 = 7, so go on" does not give "5" away.
function givesAway(text: string, answer: string): boolean {
  const chars = [...answer.replace(/\s+/g, "")].map((c) =>
    c.replace(/[\\^$.*+?()[\]{}|/]/, "\\$&"),
  );
  const result = `(?<![\\p{L}\\p{N}])${chars.join("\\s*")}`;
  return new RegExp(`${result}(?=[.;!?]?\\s*$|[.;!?]\\s)`, "iu").test(text);
}

// Whether a graded row makes a new card: an unprompted Check on a question the tutor asked (a row
// asked again from a card reschedules that card instead).
export function makesCard(rows: TurnRow[], n: number): boolean {
  const row = rows.find((r) => r.n === n);
  if (row === undefined || row.retestOf !== undefined || row.phase === "review") return false;
  return checksOf(rows).find((c) => c.n === n)?.prompted === false;
}

// The cards that come back, in a re-test and in `tuitor review`: of each Concept the CARDS_PER_CONCEPT
// hardest (the newest first when equal), and each one the learner ever missed. An easier question on
// the same Concept that they answered right adds work and shows little.
export function cardsOf(rows: TurnRow[]): Card[] {
  const missed = new Set(
    rows
      .filter((r) => r.verdict !== undefined && r.verdict !== "correct")
      .map((r) => r.retestOf ?? r.n),
  );
  const kept = new Map<string, number>();
  return rows
    .filter((r): r is Card => r.dueMs !== undefined)
    .sort((a, b) => b.question.targetLevel - a.question.targetLevel || b.n - a.n)
    .filter((card) => {
      const place = (kept.get(card.question.concept) ?? 0) + 1;
      kept.set(card.question.concept, place);
      return place <= CARDS_PER_CONCEPT || missed.has(card.n);
    });
}

// The card the app asks again in the lesson, with no model call (spec 12 §6.5): in the teach loop,
// right after the app graded an answer (a multiple-choice option or code; a typed answer waits for the
// tutor's grade, which comes with the tutor's next question), and RETEST_EVERY questions after the
// last re-test or the placement test. A card on another Concept that the lesson already taught (a miss
// in the placement test waits for its lesson): one the learner missed the last time first, else a card
// of the Concept whose latest Check is the oldest: the one asked again the fewest times, then the one
// with the highest target (an easy question asked again shows little).
function pickRetestCard(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  allowFree: boolean,
): TurnRow | undefined {
  if (phaseOf(plan, rows, target) !== "teach") return undefined;
  const lesson = lessonRows(rows);
  const last = lesson.at(-1);
  const eligible =
    last !== undefined &&
    (allowFree ? last.question.kind === "free" : last.question.kind !== "free") &&
    last.reply !== undefined &&
    last.reply.kind !== "tellMe" &&
    last.verdict !== undefined;
  if (!eligible) return undefined;
  const after = Math.max(
    lesson.findLastIndex((r) => r.retestOf !== undefined),
    lesson.findLastIndex((r) => r.phase === "placement"),
  );
  if (lesson.length - 1 - after < RETEST_EVERY) return undefined;
  const taught = new Set(
    lesson
      .filter((r) => r.phase === "teach" && r.retestOf === undefined)
      .map((r) => r.question.concept),
  );
  taught.delete(last.question.concept);
  const cards = cardsOf(rows).filter((c) => taught.has(c.question.concept));
  const lastVerdict = (card: TurnRow) =>
    rows.findLast((r) => (r.n === card.n || r.retestOf === card.n) && r.verdict !== undefined)
      ?.verdict;
  const byDue = (a: Card, b: Card) => a.dueMs - b.dueMs;
  const missed = cards.filter((c) => lastVerdict(c) !== "correct").sort(byDue);
  if (missed[0] !== undefined) return missed[0];
  const lastCheck = (concept: string) =>
    rows.findLast((r) => r.question.concept === concept && r.verdict !== undefined)?.n ?? 0;
  const repeats = (card: TurnRow) => rows.filter((r) => r.retestOf === card.n).length;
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
): TurnRow | undefined {
  return pickRetestCard(plan, rows, target, false);
}

// The card the app asks again right after the tutor grades a free answer in the teach loop.
export function retestCardAfterGrade(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
): TurnRow | undefined {
  return pickRetestCard(plan, rows, target, true);
}

// Whether grading the learner's last free answer in teach will immediately trigger a re-test card.
export function retestAfterGrade(plan: PlanEntry[], rows: TurnRow[], target: number): boolean {
  const last = lessonRows(rows).at(-1);
  if (
    last?.reply?.kind !== "text" ||
    last.verdict !== undefined ||
    last.question.kind !== "free" ||
    last.phase !== "teach"
  )
    return false;
  if (endsIfCorrect(plan, rows, target)) return false;
  return retestCardAfterGrade(plan, withGrade(rows, "correct"), target) !== undefined;
}

// The Concepts the learner missed most (up to 3), with the misconceptions their answers showed: the
// summary when the course is done.
export function weakestOf(plan: PlanEntry[], rows: TurnRow[]): WeakArea[] {
  return plan
    .map((p) => {
      const missed = rows.filter(
        (r) => r.question.concept === p.id && r.verdict !== undefined && r.verdict !== "correct",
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

// Whether grading the learner's last answer correct completes the course: the tutor then sends the
// grade only. True only for a typed answer to the last question of a final-test run.
export function endsIfCorrect(plan: PlanEntry[], rows: TurnRow[], target: number): boolean {
  const last = lessonRows(rows).at(-1);
  if (last?.reply?.kind !== "text" || last.verdict !== undefined || last.question.kind !== "free")
    return false;
  return phaseOf(plan, withGrade(rows, "correct"), target) === "done";
}

// The daemon's grade of a reply to a multiple-choice question: the option text as typed, else with no
// ")" or "." at its end, else a letter (A–E), else a number (1–5) — the text first, so "O(n)" picks the
// option "O(n)", and "5." the option "5" when the options are numbers. Anything else is a message to the
// tutor, not an answer (undefined).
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

// The sandbox source that runs `code` against a code question's tests: the code, then each test in its
// own try, with the results and any thrown error per test as the program's final value (JSON). The
// value channel carries the verdict, so console output cannot forge it; the intrinsics the tests need
// are captured before the code runs, so code that replaces them cannot either.
export function testSource(code: string, tests: string[]): string {
  const thunks = tests.map((t) => `function(){return (${t}\n)}`).join(",");
  return [
    `const __B=Boolean,__J=JSON.stringify,__S=String,__T=[${thunks}],__N=__T.length;`,
    code,
    ";(function(){var p=[],e=[];for(var i=0;i<__N;i++){try{p.push(__B(__T[i]()));e.push(null)}catch(x){p.push(false);e.push(x&&x.message?__S(x.name||'Error')+': '+__S(x.message):__S(x))}}return __J({p:p,e:e})})()",
  ].join("\n");
}

// The test run read off the sandbox's result: one pass/fail per test (and any per-test thrown errors),
// or the error when the code itself did not run (then every test fails).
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

// Runs `code` against a code question's tests (the daemon backs it with the sandbox).
export type RunTests = (code: string, task: CodeTask) => TestRun;

// The daemon's grade of code: every test passes → correct, some → partial, none → wrong.
export function gradeCode(run: TestRun): Verdict {
  const passed = run.passed.filter(Boolean).length;
  if (passed === run.passed.length) return "correct";
  return passed > 0 ? "partial" : "wrong";
}

// The daemon's verdict on a reply to the open lesson question, or why the reply is not taken: an
// option of a multiple-choice question and code for a code question are graded here, and "just tell
// me" on a test question (the final test or a re-test) is a miss. Any other reply is a message for
// the tutor (no verdict); on a test question that the app grades, the learner must answer it.
export function gradeReply(
  open: TurnRow,
  reply: Reply,
): { verdict?: Verdict } | { refuse: string } {
  const tested = open.phase === "final" || open.retestOf !== undefined;
  if (reply.kind === "tellMe") return tested ? { verdict: "wrong" } : {};
  if (reply.kind === "code") return { verdict: gradeCode(reply.run) };
  if (open.question.kind === "mcq") {
    const verdict = gradeChoice(open.question, reply.text);
    if (verdict !== undefined) return { verdict };
  }
  if ((tested || open.phase === "placement") && open.question.kind === "mcq")
    return {
      refuse:
        open.phase === "placement"
          ? 'pick one of the options (a letter, a number or the option text), or say "just tell me"'
          : "this is a test question: pick one of the options (a letter, a number or the option text)",
    };
  if (tested && open.question.kind === "code")
    return {
      refuse: 'this is a test question: submit your code from the editor, or say "just tell me"',
    };
  return {};
}

export const MAX_SOURCE_REF_LINES = 80;
const MAX_SNIPPET_CHARS = 4000;

// Validate a `sourceRef` against the Track's attached source files and slice the exact lines into
// a `CodeSnippet`. The daemon runs this so the model never hallucinates code and every review card
// keeps the exact excerpt verbatim.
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

// Check one model turn against the rules. Returns the refusal reason, or undefined when the turn
// may be recorded. `plan` is the Track's plan before this turn (empty in the start phase). A code
// question needs `runTests`: its model answer must pass every test, and its starter must fail one. Each
// picture must be one that the app can draw.
export function refuseTurn(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  turn: TutorTurn & { turn: number },
  runTests?: RunTests,
  sources: readonly TrackSource[] = [],
): string | undefined {
  if (phaseOf(plan, rows, target) === "done")
    return "the course is complete: there is no next turn";
  if (!turnOwed(rows)) return "the learner has not replied to the last question yet";
  if (turn.turn !== rows.length + 1)
    return `this is turn ${rows.length + 1}, not ${turn.turn} (a stale or repeated turn)`;
  if (plan.length === 0 && turn.plan === undefined)
    return "the first turn must send the plan: 4 to 10 concepts";
  if (plan.length > 0 && turn.plan !== undefined) return "the plan is set on the first turn only";
  const fullPlan = turn.plan ?? plan;
  const ids = fullPlan.map((p) => p.id);
  if (new Set(ids).size !== ids.length) return "the plan has the same concept id twice";
  const last = lessonRows(rows).at(-1);
  const typedAnswer =
    last?.reply?.kind === "text" && last.question.kind === "free" && last.verdict === undefined;
  if (turn.grade !== undefined) {
    if (last?.verdict !== undefined)
      return `the app already graded the last reply (${last.verdict}): send no grade`;
    if (!typedAnswer)
      return last?.question.kind === "mcq"
        ? "do not grade a reply to a multiple-choice question; the app grades it"
        : last?.question.kind === "code"
          ? "do not grade a reply to a code question; the app runs its tests"
          : "there is no typed answer to a free question to grade";
  } else if (typedAnswer && (last.phase === "final" || last.retestOf !== undefined)) {
    return "grade the learner's reply: a test question is always graded (a reply that does not answer it is wrong)";
  } else if (typedAnswer && last.phase === "teach" && !turn.explain) {
    return "the learner's reply has no grade: grade it, or, when it is a question or a request and not an answer, answer it in explain";
  }
  const graded = withGrade(rows, turn.grade?.verdict);
  const phase = phaseOf(fullPlan, graded, target);
  const q = turn.question;
  if (phase === "done") {
    if (q !== undefined || (turn.explain ?? "").length > 0)
      return "your grade completes the course: send only the grade, with no question and no explain";
    return undefined;
  }
  if (
    turn.grade !== undefined &&
    phase === "teach" &&
    retestCardAfterGrade(fullPlan, graded, target) !== undefined
  ) {
    if (q !== undefined || (turn.explain ?? "").length > 0)
      return "a re-test is due after your grade: send only the grade, with no question and no explain";
    return undefined;
  }
  if (q === undefined)
    return "send the next question (leave it out only when your grade completes the course)";
  if (!ids.includes(q.concept))
    return `the question's concept "${q.concept}" is not in the plan (${ids.join(", ")})`;
  if (q.kind === "mcq") {
    const n = q.options?.length ?? 0;
    if (n < 3 || n > 5) return "a multiple-choice question needs 3 to 5 options";
    if (q.answerIndex === undefined || q.answerIndex >= n)
      return "a multiple-choice question needs answerIndex pointing at one of its options";
  } else if (q.options !== undefined || q.answerIndex !== undefined) {
    return `a ${q.kind} question has no options; use kind mcq for options`;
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
  if (phase === "final") {
    const left = finalLeft(fullPlan, graded);
    if (left.length > 0 && !left.includes(q.concept))
      return `final test: ask about a concept it has not covered yet (${left.join(", ")})`;
    if (left.length === 0 && q.form !== "connect")
      return "final test: every concept is covered, so this is the integrative question: form connect, joining two or more concepts";
  }
  if ((turn.explain ?? "").length > 0) {
    if (phase === "placement")
      return "no teaching before the placement test is over: leave explain out";
    if (phase === "final") return "no teaching during the final test: leave explain out";
    const allowed = explainAllowed(fullPlan, graded, target);
    // A typed reply that the tutor does not grade is a question from the learner: it gets an answer.
    if (typedAnswer && turn.grade === undefined) allowed.push(last.question.concept);
    if (!allowed.includes(q.concept))
      return `explain is not allowed for "${q.concept}" now; ask a narrower question instead (allowed: ${allowed.join(", ") || "none"})`;
  }
  return undefined;
}

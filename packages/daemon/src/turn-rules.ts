import type {
  ConceptLevel,
  FsrsGrade,
  LevelChange,
  LoopPhase,
  PlanEntry,
  Question,
  Reply,
  RowPhase,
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
  reply?: Reply;
  verdict?: Verdict;
  misconception?: string;
  // The card (its turn) this row asked again.
  retestOf?: number;
  // Set on a card: when it is due next.
  dueMs?: number;
};

// A Check: one graded answer, with `prompted` true when the tutor explained this Concept, or the
// learner said "just tell me" on it, since the previous Check on it. `drop` marks a miss that lowers
// the level: in the final test, or on a card asked again.
export type Check = {
  n: number;
  concept: string;
  targetLevel: number;
  form: Question["form"];
  verdict: Verdict;
  phase: RowPhase;
  prompted: boolean;
  drop: boolean;
};

export const MIN_PLACEMENT = 3;
export const MAX_PLACEMENT = 5;
// The app asks a card again in the lesson after this many teach questions.
export const RETEST_EVERY = 5;

// A card's FSRS grade from a verdict (spec 12 §6.5).
export const CARD_GRADE: Record<Verdict, FsrsGrade> = {
  correct: "good",
  partial: "hard",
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
  const placed = lessonRows(rows).filter((r) => r.phase === "placement").length;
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
    if (explained(r) || r.reply?.kind === "tellMe") promptedSince.set(c, true);
    if (r.verdict === undefined) continue;
    checks.push({
      n: r.n,
      concept: c,
      targetLevel: r.question.targetLevel,
      form: r.question.form,
      verdict: r.verdict,
      phase: r.phase,
      prompted: promptedSince.get(c) === true,
      drop: r.verdict !== "correct" && (r.phase === "final" || r.retestOf !== undefined),
    });
    promptedSince.set(c, false);
  }
  return checks;
}

// The level the ordinary rule gives: level L needs 2+ correct Checks at target ≥ L, 1+ of them
// unprompted; level 5 also needs a correct Check of form "edge" and one of form "explain" at
// target 5. "Partial" counts as wrong.
function ruleLevel(checks: Check[]): number {
  const correct = checks.filter((c) => c.verdict === "correct");
  for (let level = 5; level >= 1; level--) {
    const atLevel = correct.filter((c) => c.targetLevel >= level);
    if (atLevel.length < 2 || !atLevel.some((c) => !c.prompted)) continue;
    if (
      level === 5 &&
      !(["edge", "explain"] as const).every((f) => atLevel.some((c) => c.form === f))
    )
      continue;
    return level;
  }
  return 0;
}

// One Concept's level from its Checks (in turn order). Only the Checks since the last drop are
// evidence: a missed re-test or review lowers the level by 1, a final-test miss puts it one below the
// target (back to the teach loop). A correct placement answer gives a provisional level, capped below
// the lowest wrong placement answer. It shows until the ordinary rule reaches it (the placement answer
// and one more correct Check at that target or higher) or a later Check misses.
export function levelOf(checks: Check[], target: number): { level: number; provisional?: number } {
  let level = 0;
  let evidence: Check[] = [];
  for (const c of checks) {
    if (c.drop) {
      level = Math.max(0, c.phase === "final" ? Math.min(level - 1, target - 1) : level - 1);
      evidence = [];
      continue;
    }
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
// "just tell me" on it; or 2 misses on it since its last correct answer; or it is new material
// (level 0–1, provisional level included, and never explained).
export function explainAllowed(plan: PlanEntry[], rows: TurnRow[], target: number): string[] {
  if (phaseOf(plan, rows, target) !== "teach") return [];
  // A provisional placement level counts here: a learner who showed level 2 in placement is not
  // meeting the Concept for the first time.
  const levels = new Map(levelsOf(plan, rows, target).map((l) => [l.id, l.provisional ?? l.level]));
  const lesson = lessonRows(rows);
  const last = lesson.at(-1);
  return plan
    .map((p) => p.id)
    .filter((id) => {
      if (last?.reply?.kind === "tellMe" && last.question.concept === id) return true;
      const on = lesson.filter((r) => r.question.concept === id);
      const sinceCorrect = on.slice(on.findLastIndex((r) => r.verdict === "correct") + 1);
      if (sinceCorrect.filter((r) => r.verdict !== undefined).length >= 2) return true;
      return (levels.get(id) ?? 0) <= 1 && !on.some(explained);
    });
}

// Whether a graded row makes a new card: an unprompted Check on a question the tutor asked (a row
// asked again from a card reschedules that card instead).
export function makesCard(rows: TurnRow[], n: number): boolean {
  const row = rows.find((r) => r.n === n);
  if (row === undefined || row.retestOf !== undefined || row.phase === "review") return false;
  return checksOf(rows).find((c) => c.n === n)?.prompted === false;
}

// The card the app asks again in the lesson, with no model call (spec 12 §6.5): in the teach loop,
// right after the app graded a multiple-choice answer (a typed answer waits for the tutor's grade,
// which comes with the tutor's next question), and RETEST_EVERY questions after the last re-test or
// the placement test. A card on another Concept: one the learner missed the last time first, else
// the card of the Concept whose latest Check is the oldest.
export function retestCard(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
): TurnRow | undefined {
  if (phaseOf(plan, rows, target) !== "teach") return undefined;
  const lesson = lessonRows(rows);
  const last = lesson.at(-1);
  if (last?.question.kind !== "mcq" || last.reply?.kind !== "text" || last.verdict === undefined)
    return undefined;
  const after = Math.max(
    lesson.findLastIndex((r) => r.retestOf !== undefined),
    lesson.findLastIndex((r) => r.phase === "placement"),
  );
  if (lesson.length - 1 - after < RETEST_EVERY) return undefined;
  const cards = rows.filter(
    (r) => r.dueMs !== undefined && r.question.concept !== last.question.concept,
  );
  const lastVerdict = (card: TurnRow) =>
    rows.findLast((r) => (r.n === card.n || r.retestOf === card.n) && r.verdict !== undefined)
      ?.verdict;
  const byDue = (a: TurnRow, b: TurnRow) => (a.dueMs ?? 0) - (b.dueMs ?? 0);
  const missed = cards.filter((c) => lastVerdict(c) !== "correct").sort(byDue);
  if (missed[0] !== undefined) return missed[0];
  const lastCheck = (concept: string) =>
    rows.findLast((r) => r.question.concept === concept && r.verdict !== undefined)?.n ?? 0;
  return cards.sort(
    (a, b) => lastCheck(a.question.concept) - lastCheck(b.question.concept) || byDue(a, b),
  )[0];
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

// The daemon's grade of a reply to a multiple-choice question: the option text, else a letter (A–E),
// else a number (1–5) — the text first, so "5" picks the option "5" when the options are numbers.
// Anything else is a message to the tutor, not an answer (undefined).
export function gradeChoice(question: Question, text: string): Verdict | undefined {
  const options = question.options ?? [];
  const t = text.trim().replace(/[).]$/, "");
  let picked = options.findIndex((o) => o.trim().toLowerCase() === t.toLowerCase());
  if (picked < 0 && /^[a-e]$/i.test(t)) picked = t.toUpperCase().charCodeAt(0) - 65;
  else if (picked < 0 && /^[1-5]$/.test(t)) picked = Number(t) - 1;
  if (picked < 0 || picked >= options.length) return undefined;
  return picked === question.answerIndex ? "correct" : "wrong";
}

// Check one model turn against the rules. Returns the refusal reason, or undefined when the turn
// may be recorded. `plan` is the Track's plan before this turn (empty in the start phase).
export function refuseTurn(
  plan: PlanEntry[],
  rows: TurnRow[],
  target: number,
  turn: TutorTurn & { turn: number },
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
    if (!typedAnswer)
      return last?.question.kind === "mcq"
        ? "do not grade a reply to a multiple-choice question; the app grades it"
        : "there is no typed answer to a free question to grade";
  } else if (typedAnswer && (last.phase === "final" || last.retestOf !== undefined)) {
    return "grade the learner's reply: a test question is always graded (a reply that does not answer it is wrong)";
  }
  const graded = withGrade(rows, turn.grade?.verdict);
  const phase = phaseOf(fullPlan, graded, target);
  const q = turn.question;
  if (phase === "done") {
    if (q !== undefined || (turn.explain ?? "").length > 0)
      return "your grade completes the course: send only the grade, with no question and no explain";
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
    return "a free question has no options; use kind mcq for options";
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
    if (!allowed.includes(q.concept))
      return `explain is not allowed for "${q.concept}" now; ask a narrower question instead (allowed: ${allowed.join(", ") || "none"})`;
  }
  return undefined;
}

import type {
  ConceptLevel,
  LevelChange,
  LoopPhase,
  PlanEntry,
  Question,
  Reply,
  TutorTurn,
  Verdict,
} from "@tuitor/schemas";

// The teaching rules of the Socratic loop (spec 12 §6.3–6.4) as pure functions over a Track's turn
// rows. Nothing here is stored: the phase, the Checks, whether a Check was prompted, the levels and
// the explain allowance are all derived from the rows, so the rows stay the one source of truth.
// Concept ids here are the short keys the model sees.

export type TurnRow = {
  n: number;
  phase: "placement" | "teach";
  question: Question;
  explain?: string;
  reply?: Reply;
  verdict?: Verdict;
  misconception?: string;
};

// A Check: one graded answer, with `prompted` true when the tutor explained this Concept, or the
// learner said "just tell me" on it, since the previous Check on it.
export type Check = {
  n: number;
  concept: string;
  targetLevel: number;
  form: Question["form"];
  verdict: Verdict;
  phase: TurnRow["phase"];
  prompted: boolean;
};

export const MIN_PLACEMENT = 3;
export const MAX_PLACEMENT = 5;

// The placement test asks one question per Concept, 3 at least and 5 at most.
export function placementLength(planSize: number): number {
  return Math.min(MAX_PLACEMENT, Math.max(MIN_PLACEMENT, planSize));
}

export function phaseOf(planSize: number, rows: TurnRow[]): LoopPhase {
  if (planSize === 0) return "start";
  const asked = rows.filter((r) => r.phase === "placement").length;
  return asked < placementLength(planSize) ? "placement" : "teach";
}

// The tutor owes a turn when there is none yet, or the last question has a reply.
export function turnOwed(rows: TurnRow[]): boolean {
  const last = rows.at(-1);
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

// One Concept's level from its Checks (in turn order). A correct placement answer gives a provisional
// level, capped below the lowest wrong placement answer; the first teach Check after placement
// confirms it (correct) or removes it (wrong).
export function levelOf(checks: Check[]): { level: number; provisional?: number } {
  const rule = ruleLevel(checks);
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
  const firstTeach = checks.find((c) => c.phase === "teach");
  if (firstTeach === undefined) {
    return placed > rule ? { level: rule, provisional: placed } : { level: rule };
  }
  return { level: firstTeach.verdict === "correct" ? Math.max(rule, placed) : rule };
}

export function levelsOf(plan: PlanEntry[], rows: TurnRow[]): ConceptLevel[] {
  const checks = checksOf(rows);
  return plan.map((p) => ({
    id: p.id,
    label: p.label,
    ...levelOf(checks.filter((c) => c.concept === p.id)),
  }));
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
export function explainAllowed(plan: PlanEntry[], rows: TurnRow[]): string[] {
  if (phaseOf(plan.length, rows) !== "teach") return [];
  // A provisional placement level counts here: a learner who showed level 2 in placement is not
  // meeting the Concept for the first time.
  const levels = new Map(levelsOf(plan, rows).map((l) => [l.id, l.provisional ?? l.level]));
  const last = rows.at(-1);
  return plan
    .map((p) => p.id)
    .filter((id) => {
      if (last?.reply?.kind === "tellMe" && last.question.concept === id) return true;
      const on = rows.filter((r) => r.question.concept === id);
      const sinceCorrect = on.slice(on.findLastIndex((r) => r.verdict === "correct") + 1);
      if (sinceCorrect.filter((r) => r.verdict !== undefined).length >= 2) return true;
      return (levels.get(id) ?? 0) <= 1 && !on.some(explained);
    });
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
export function refuseTurn(plan: PlanEntry[], rows: TurnRow[], turn: TutorTurn & { turn: number }) {
  if (!turnOwed(rows)) return "the learner has not replied to the last question yet";
  if (turn.turn !== rows.length + 1)
    return `this is turn ${rows.length + 1}, not ${turn.turn} (a stale or repeated turn)`;
  const phase = phaseOf(plan.length, rows);
  if (phase === "start" && turn.plan === undefined)
    return "the first turn must send the plan: 4 to 10 concepts";
  if (phase !== "start" && turn.plan !== undefined) return "the plan is set on the first turn only";
  const ids = (turn.plan ?? plan).map((p) => p.id);
  if (new Set(ids).size !== ids.length) return "the plan has the same concept id twice";
  if (!ids.includes(turn.question.concept))
    return `the question's concept "${turn.question.concept}" is not in the plan (${ids.join(", ")})`;
  const q = turn.question;
  if (q.kind === "mcq") {
    const n = q.options?.length ?? 0;
    if (n < 3 || n > 5) return "a multiple-choice question needs 3 to 5 options";
    if (q.answerIndex === undefined || q.answerIndex >= n)
      return "a multiple-choice question needs answerIndex pointing at one of its options";
  } else if (q.options !== undefined || q.answerIndex !== undefined) {
    return "a free question has no options; use kind mcq for options";
  }
  const last = rows.at(-1);
  if (turn.grade !== undefined) {
    if (last?.reply?.kind !== "text" || last.question.kind !== "free")
      return last?.question.kind === "mcq"
        ? "do not grade a reply to a multiple-choice question; the app grades it"
        : "there is no typed answer to a free question to grade";
  }
  if ((turn.explain ?? "").length > 0) {
    if (phase !== "teach")
      return "no teaching before the placement test is over: leave explain out";
    const graded =
      turn.grade !== undefined && last !== undefined
        ? rows.map((r) => (r === last ? { ...r, verdict: turn.grade?.verdict } : r))
        : rows;
    const allowed = explainAllowed(plan, graded);
    if (!allowed.includes(q.concept))
      return `explain is not allowed for "${q.concept}" now; ask a narrower question instead (allowed: ${allowed.join(", ") || "none"})`;
  }
  return undefined;
}

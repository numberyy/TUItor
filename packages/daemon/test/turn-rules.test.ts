import { describe, expect, test } from "bun:test";
import type { PlanEntry, Question, Reply, Verdict } from "@tuitor/schemas";
import {
  checksOf,
  explainAllowed,
  gradeChoice,
  levelChanges,
  levelOf,
  levelsOf,
  phaseOf,
  placementLength,
  refuseTurn,
  type TurnRow,
  turnOwed,
} from "../src/turn-rules";

const PLAN: PlanEntry[] = [
  { id: "halving", label: "rule out half" },
  { id: "invariant", label: "target stays in range" },
  { id: "bounds", label: "lo and hi updates" },
  { id: "complexity", label: "why log n" },
];

function q(concept: string, targetLevel = 1, extra: Partial<Question> = {}): Question {
  return {
    concept,
    targetLevel,
    form: "recall",
    kind: "free",
    text: `question on ${concept}`,
    modelAnswer: "x",
    ...extra,
  };
}

const said = (text: string): Reply => ({ kind: "text", text });
const tellMe: Reply = { kind: "tellMe" };

// Rows in turn order: [phase, question, reply?, verdict?, explain?]
function rows(...spec: [TurnRow["phase"], Question, Reply?, Verdict?, string?][]): TurnRow[] {
  return spec.map(([phase, question, reply, verdict, explain], i) => ({
    n: i + 1,
    phase,
    question,
    ...(reply ? { reply } : {}),
    ...(verdict ? { verdict } : {}),
    ...(explain ? { explain } : {}),
  }));
}

const placementDone = rows(
  ["placement", q("halving"), said("a"), "wrong"],
  ["placement", q("invariant"), said("a"), "wrong"],
  ["placement", q("bounds"), said("a"), "wrong"],
  ["placement", q("complexity"), said("a"), "wrong"],
);

describe("phase and turn ownership", () => {
  test("placement asks one question per concept, 3 at least and 5 at most", () => {
    expect(placementLength(2)).toBe(3);
    expect(placementLength(4)).toBe(4);
    expect(placementLength(9)).toBe(5);
  });

  test("start → placement → teach is derived from the plan and the placement rows", () => {
    expect(phaseOf(0, [])).toBe("start");
    expect(phaseOf(4, placementDone.slice(0, 3))).toBe("placement");
    expect(phaseOf(4, placementDone)).toBe("teach");
  });

  test("a turn is owed when there is none, or the last question has a reply", () => {
    expect(turnOwed([])).toBe(true);
    expect(turnOwed(rows(["placement", q("halving")]))).toBe(false);
    expect(turnOwed(rows(["placement", q("halving"), said("x")]))).toBe(true);
  });
});

describe("levels from checks (spec 12 §6.4)", () => {
  test("one correct check is not a level; two correct, one unprompted, is", () => {
    const one = checksOf(rows(["teach", q("halving", 2), said("a"), "correct"]));
    expect(levelOf(one)).toEqual({ level: 0 });
    const two = checksOf(
      rows(
        ["teach", q("halving", 2), said("a"), "correct"],
        ["teach", q("halving", 2), said("b"), "correct"],
      ),
    );
    expect(levelOf(two)).toEqual({ level: 2 });
  });

  test("two correct checks that were both prompted do not raise the level", () => {
    const prompted = checksOf(
      rows(
        ["teach", q("halving", 2), said("a"), "correct", "an explanation"],
        ["teach", q("halving", 2), tellMe],
        ["teach", q("halving", 2), said("b"), "correct"],
      ),
    );
    expect(prompted.map((c) => c.prompted)).toEqual([true, true]);
    expect(levelOf(prompted)).toEqual({ level: 0 });
  });

  test("partial counts as wrong", () => {
    const checks = checksOf(
      rows(
        ["teach", q("halving", 2), said("a"), "partial"],
        ["teach", q("halving", 2), said("b"), "correct"],
      ),
    );
    expect(levelOf(checks).level).toBe(0);
  });

  test("level 5 needs an edge and an explain check on top of two correct ones", () => {
    const plain = checksOf(
      rows(
        ["teach", q("halving", 5), said("a"), "correct"],
        ["teach", q("halving", 5), said("b"), "correct"],
      ),
    );
    expect(levelOf(plain).level).toBe(4);
    const full = checksOf(
      rows(
        ["teach", q("halving", 5, { form: "edge" }), said("a"), "correct"],
        ["teach", q("halving", 5, { form: "explain" }), said("b"), "correct"],
      ),
    );
    expect(levelOf(full).level).toBe(5);
  });

  test("a correct placement answer gives a provisional level, capped below a wrong one", () => {
    const placed = checksOf(
      rows(
        ["placement", q("halving", 3), said("a"), "correct"],
        ["placement", q("halving", 4), said("b"), "wrong"],
      ),
    );
    expect(levelOf(placed)).toEqual({ level: 0, provisional: 3 });
    const capped = checksOf(
      rows(
        ["placement", q("halving", 4), said("a"), "wrong"],
        ["placement", q("halving", 4), said("b"), "correct"],
      ),
    );
    expect(levelOf(capped)).toEqual({ level: 0 });
  });

  test("the first teach check confirms the provisional level, or removes it", () => {
    const placement: [TurnRow["phase"], Question, Reply?, Verdict?][] = [
      ["placement", q("halving", 3), said("a"), "correct"],
    ];
    const confirmed = checksOf(
      rows(...placement, ["teach", q("halving", 1), said("b"), "correct"]),
    );
    expect(levelOf(confirmed)).toEqual({ level: 3 });
    const removed = checksOf(rows(...placement, ["teach", q("halving", 1), said("b"), "wrong"]));
    expect(levelOf(removed)).toEqual({ level: 0 });
  });

  test("levelChanges names what one write changed, and nothing for an unchanged map", () => {
    const placed = rows(
      ["placement", q("halving", 2), said("a"), "correct"],
      ["placement", q("invariant", 1), said("a"), "wrong"],
      ["placement", q("bounds", 1), said("a"), "wrong"],
      ["placement", q("complexity", 1), said("a"), "wrong"],
      ["teach", q("halving", 2), said("b")],
    );
    const graded = placed.map((r) => (r.n === 5 ? { ...r, verdict: "correct" as const } : r));
    const before = levelsOf(PLAN, placed);
    const after = levelsOf(PLAN, graded);
    expect(levelChanges(before, after)).toEqual([
      { concept: "halving", label: "rule out half", from: "2?", to: "2" },
    ]);
    expect(after.map((l) => l.level)).toEqual([2, 0, 0, 0]);
    expect(levelChanges(after, after)).toEqual([]);
    expect(levelChanges([], levelsOf(PLAN, []))).toEqual([]);
  });
});

describe("explain allowance (spec 12 §6.3)", () => {
  test("never during placement", () => {
    expect(explainAllowed(PLAN, placementDone.slice(0, 2))).toEqual([]);
  });

  test("new material: level 0–1 and never explained", () => {
    expect(explainAllowed(PLAN, placementDone)).toEqual([
      "halving",
      "invariant",
      "bounds",
      "complexity",
    ]);
    const explainedOnce = [
      ...placementDone,
      {
        n: 5,
        phase: "teach" as const,
        question: q("halving"),
        explain: "here is how",
        reply: said("ok"),
      },
    ];
    expect(explainAllowed(PLAN, explainedOnce)).not.toContain("halving");
    const placedAt2 = rows(
      ["placement", q("halving", 2), said("a"), "correct"],
      ...placementDone
        .slice(1)
        .map(
          (r) =>
            [r.phase, r.question, r.reply, r.verdict] as [
              TurnRow["phase"],
              Question,
              Reply?,
              Verdict?,
            ],
        ),
    );
    expect(explainAllowed(PLAN, placedAt2)).not.toContain("halving");
  });

  test("two misses since the last correct answer, or just-tell-me", () => {
    const leveled = rows(
      ["placement", q("halving", 2), said("a"), "correct"],
      ["placement", q("invariant", 2), said("a"), "correct"],
      ["placement", q("bounds", 2), said("a"), "correct"],
      ["placement", q("complexity", 2), said("a"), "correct"],
      ["teach", q("bounds", 2), said("a"), "correct"],
      ["teach", q("halving", 2), said("a"), "correct"],
      ["teach", q("invariant", 2), said("a"), "correct"],
      ["teach", q("complexity", 2), said("a"), "correct"],
    );
    expect(explainAllowed(PLAN, leveled)).toEqual([]);
    const twoMisses = rows(
      ...leveled.map(
        (r) =>
          [r.phase, r.question, r.reply, r.verdict] as [
            TurnRow["phase"],
            Question,
            Reply?,
            Verdict?,
          ],
      ),
      ["teach", q("bounds", 3), said("x"), "wrong"],
      ["teach", q("bounds", 3), said("y"), "partial"],
    );
    expect(explainAllowed(PLAN, twoMisses)).toEqual(["bounds"]);
    const told = rows(
      ...leveled.map(
        (r) =>
          [r.phase, r.question, r.reply, r.verdict] as [
            TurnRow["phase"],
            Question,
            Reply?,
            Verdict?,
          ],
      ),
      ["teach", q("invariant", 3), tellMe],
    );
    expect(explainAllowed(PLAN, told)).toEqual(["invariant"]);
  });
});

describe("the daemon grades multiple-choice replies", () => {
  const mcq = q("halving", 1, { kind: "mcq", options: ["4", "5", "3"], answerIndex: 1 });

  test("a letter, a number, or the option text", () => {
    expect(gradeChoice(mcq, "B")).toBe("correct");
    expect(gradeChoice(mcq, "b)")).toBe("correct");
    expect(gradeChoice(mcq, "3")).toBe("wrong");
    // The options here are numbers: "5" is the option text, not the fifth option.
    expect(gradeChoice(mcq, "5")).toBe("correct");
    expect(gradeChoice(mcq, "a")).toBe("wrong");
  });

  test("anything else is a message to the tutor, not an answer", () => {
    expect(gradeChoice(mcq, "why is it not 4?")).toBeUndefined();
    expect(gradeChoice(mcq, "D")).toBeUndefined();
  });
});

describe("refuseTurn — the rules a model turn must pass", () => {
  const start = { turn: 1, plan: PLAN, question: q("halving") };

  test("the first turn must carry the plan, and only the first", () => {
    expect(refuseTurn([], [], start)).toBeUndefined();
    expect(refuseTurn([], [], { turn: 1, question: q("halving") })).toContain("must send the plan");
    const r = rows(["placement", q("halving"), said("a")]);
    expect(refuseTurn(PLAN, r, { ...start, turn: 2 })).toContain("first turn only");
  });

  test("a stale or doubled turn is refused, and so is a turn before the learner replied", () => {
    const r = rows(["placement", q("halving"), said("a")]);
    expect(refuseTurn(PLAN, r, { turn: 1, question: q("invariant") })).toContain("not 1");
    expect(
      refuseTurn(PLAN, rows(["placement", q("halving")]), { turn: 2, question: q("invariant") }),
    ).toContain("not replied");
  });

  test("the question must name a concept of the plan, and mcq needs 3–5 options and an answer", () => {
    expect(refuseTurn([], [], { ...start, question: q("sorting") })).toContain("not in the plan");
    const two = q("halving", 1, { kind: "mcq", options: ["a", "b"], answerIndex: 0 });
    expect(refuseTurn([], [], { ...start, question: two })).toContain("3 to 5 options");
    const noAnswer = q("halving", 1, { kind: "mcq", options: ["a", "b", "c"] });
    expect(refuseTurn([], [], { ...start, question: noAnswer })).toContain("answerIndex");
  });

  test("no grade on a multiple-choice reply; no explain during placement", () => {
    const mcqRow = rows([
      "placement",
      q("halving", 1, { kind: "mcq", options: ["a", "b", "c"], answerIndex: 0 }),
      said("A"),
      "correct",
    ]);
    expect(
      refuseTurn(PLAN, mcqRow, {
        turn: 2,
        grade: { verdict: "correct" },
        question: q("invariant"),
      }),
    ).toContain("multiple-choice");
    const freeRow = rows(["placement", q("halving"), said("idk")]);
    expect(
      refuseTurn(PLAN, freeRow, { turn: 2, explain: "halving means…", question: q("invariant") }),
    ).toContain("placement");
    expect(
      refuseTurn(PLAN, freeRow, { turn: 2, explain: "", question: q("invariant") }),
    ).toBeUndefined();
  });

  test("explain in teach only where allowed — and the turn's own grade counts as the second miss", () => {
    const leveled = rows(
      ["placement", q("halving", 2), said("a"), "correct"],
      ["placement", q("invariant", 2), said("a"), "correct"],
      ["placement", q("bounds", 2), said("a"), "correct"],
      ["placement", q("complexity", 2), said("a"), "correct"],
      ["teach", q("bounds", 2), said("a"), "correct"],
      ["teach", q("bounds", 3), said("x"), "wrong"],
      ["teach", q("bounds", 3), said("y")],
    );
    const explainBounds = {
      turn: 8,
      explain: "lo moves past mid because…",
      question: q("bounds", 3),
    };
    expect(refuseTurn(PLAN, leveled, explainBounds)).toContain("not allowed");
    expect(
      refuseTurn(PLAN, leveled, { ...explainBounds, grade: { verdict: "wrong" } }),
    ).toBeUndefined();
  });
});

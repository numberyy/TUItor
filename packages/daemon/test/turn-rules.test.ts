import { describe, expect, test } from "bun:test";
import type { PlanEntry, Question, Reply, Verdict } from "@tuitor/schemas";
import {
  checksOf,
  endsIfCorrect,
  explainAllowed,
  finalOf,
  gradeChoice,
  levelChanges,
  levelOf,
  levelsOf,
  makesCard,
  phaseOf,
  placementLength,
  RETEST_EVERY,
  refuseTurn,
  retestCard,
  type TurnRow,
  turnOwed,
  weakestOf,
} from "../src/turn-rules";

// The target level of the course (the default).
const T = 4;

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
function rows(
  ...spec: (readonly [TurnRow["phase"], Question, Reply?, Verdict?, string?])[]
): TurnRow[] {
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
    expect(phaseOf([], [], T)).toBe("start");
    expect(phaseOf(PLAN, placementDone.slice(0, 3), T)).toBe("placement");
    expect(phaseOf(PLAN, placementDone, T)).toBe("teach");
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
    expect(levelOf(one, T)).toEqual({ level: 0 });
    const two = checksOf(
      rows(
        ["teach", q("halving", 2), said("a"), "correct"],
        ["teach", q("halving", 2), said("b"), "correct"],
      ),
    );
    expect(levelOf(two, T)).toEqual({ level: 2 });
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
    expect(levelOf(prompted, T)).toEqual({ level: 0 });
  });

  test("partial counts as wrong", () => {
    const checks = checksOf(
      rows(
        ["teach", q("halving", 2), said("a"), "partial"],
        ["teach", q("halving", 2), said("b"), "correct"],
      ),
    );
    expect(levelOf(checks, T).level).toBe(0);
  });

  test("level 5 needs an edge and an explain check on top of two correct ones", () => {
    const plain = checksOf(
      rows(
        ["teach", q("halving", 5), said("a"), "correct"],
        ["teach", q("halving", 5), said("b"), "correct"],
      ),
    );
    expect(levelOf(plain, T).level).toBe(4);
    const full = checksOf(
      rows(
        ["teach", q("halving", 5, { form: "edge" }), said("a"), "correct"],
        ["teach", q("halving", 5, { form: "explain" }), said("b"), "correct"],
      ),
    );
    expect(levelOf(full, T).level).toBe(5);
  });

  test("a correct placement answer gives a provisional level, capped below a wrong one", () => {
    const placed = checksOf(
      rows(
        ["placement", q("halving", 3), said("a"), "correct"],
        ["placement", q("halving", 4), said("b"), "wrong"],
      ),
    );
    expect(levelOf(placed, T)).toEqual({ level: 0, provisional: 3 });
    const capped = checksOf(
      rows(
        ["placement", q("halving", 4), said("a"), "wrong"],
        ["placement", q("halving", 4), said("b"), "correct"],
      ),
    );
    expect(levelOf(capped, T)).toEqual({ level: 0 });
  });

  test("a correct check at the placed level or higher confirms the provisional level", () => {
    const placement: [TurnRow["phase"], Question, Reply?, Verdict?][] = [
      ["placement", q("halving", 3), said("a"), "correct"],
    ];
    const confirmed = checksOf(
      rows(...placement, ["teach", q("halving", 3), said("b"), "correct"]),
    );
    expect(levelOf(confirmed, T)).toEqual({ level: 3 });
    // No confirmed level L without 2 correct Checks at L or higher (spec 12 §11, gate 1): a correct
    // answer to an easier question gives level 1 and keeps the placement level provisional.
    const easier = checksOf(rows(...placement, ["teach", q("halving", 1), said("b"), "correct"]));
    expect(levelOf(easier, T)).toEqual({ level: 1, provisional: 3 });
  });

  test("any later miss removes the provisional level", () => {
    const removed = checksOf(
      rows(
        ["placement", q("halving", 3), said("a"), "correct"],
        ["teach", q("halving", 1), said("b"), "wrong"],
      ),
    );
    expect(levelOf(removed, T)).toEqual({ level: 0 });
  });

  test("a missed re-test or review lowers the level by 1, and older evidence stops counting", () => {
    const atThree = rows(
      ["teach", q("halving", 3), said("a"), "correct"],
      ["teach", q("halving", 3), said("b"), "correct"],
      ["review", q("halving", 3), said("c"), "wrong"],
    );
    atThree[2] = { ...(atThree[2] as TurnRow), retestOf: 1 };
    expect(levelOf(checksOf(atThree.slice(0, 2)), T).level).toBe(3);
    expect(levelOf(checksOf(atThree), T).level).toBe(2);
    // One correct Check after the drop is not enough to get level 3 back: it needs two.
    const oneMore = [...atThree, { ...(atThree[0] as TurnRow), n: 4, phase: "teach" as const }];
    expect(levelOf(checksOf(oneMore), T).level).toBe(2);
    const twoMore = [...oneMore, { ...(atThree[0] as TurnRow), n: 5, phase: "teach" as const }];
    expect(levelOf(checksOf(twoMore), T).level).toBe(3);
    // A miss in the teach loop is learning, not a drop.
    const teachMiss = rows(
      ["teach", q("halving", 3), said("a"), "correct"],
      ["teach", q("halving", 3), said("b"), "correct"],
      ["teach", q("halving", 3), said("c"), "wrong"],
    );
    expect(levelOf(checksOf(teachMiss), T).level).toBe(3);
  });

  test("a final-test miss puts the level one below the target", () => {
    const atFive = rows(
      ["teach", q("halving", 5, { form: "edge" }), said("a"), "correct"],
      ["teach", q("halving", 5, { form: "explain" }), said("b"), "correct"],
      ["final", q("halving", 4), said("c"), "wrong"],
    );
    expect(levelOf(checksOf(atFive.slice(0, 2)), T).level).toBe(5);
    expect(levelOf(checksOf(atFive), T).level).toBe(T - 1);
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
    const before = levelsOf(PLAN, placed, T);
    const after = levelsOf(PLAN, graded, T);
    expect(levelChanges(before, after)).toEqual([
      { concept: "halving", label: "rule out half", from: "2?", to: "2" },
    ]);
    expect(after.map((l) => l.level)).toEqual([2, 0, 0, 0]);
    expect(levelChanges(after, after)).toEqual([]);
    expect(levelChanges([], levelsOf(PLAN, [], T))).toEqual([]);
  });
});

describe("explain allowance (spec 12 §6.3)", () => {
  test("never during placement", () => {
    expect(explainAllowed(PLAN, placementDone.slice(0, 2), T)).toEqual([]);
  });

  test("new material: level 0–1 and never explained", () => {
    expect(explainAllowed(PLAN, placementDone, T)).toEqual([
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
    expect(explainAllowed(PLAN, explainedOnce, T)).not.toContain("halving");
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
    expect(explainAllowed(PLAN, placedAt2, T)).not.toContain("halving");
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
    expect(explainAllowed(PLAN, leveled, T)).toEqual([]);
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
    expect(explainAllowed(PLAN, twoMisses, T)).toEqual(["bounds"]);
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
    expect(explainAllowed(PLAN, told, T)).toEqual(["invariant"]);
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
    expect(refuseTurn([], [], T, start)).toBeUndefined();
    expect(refuseTurn([], [], T, { turn: 1, question: q("halving") })).toContain(
      "must send the plan",
    );
    const r = rows(["placement", q("halving"), said("a")]);
    expect(refuseTurn(PLAN, r, T, { ...start, turn: 2 })).toContain("first turn only");
  });

  test("a stale or doubled turn is refused, and so is a turn before the learner replied", () => {
    const r = rows(["placement", q("halving"), said("a")]);
    expect(refuseTurn(PLAN, r, T, { turn: 1, question: q("invariant") })).toContain("not 1");
    expect(
      refuseTurn(PLAN, rows(["placement", q("halving")]), T, { turn: 2, question: q("invariant") }),
    ).toContain("not replied");
  });

  test("the question must name a concept of the plan, and mcq needs 3–5 options and an answer", () => {
    expect(refuseTurn([], [], T, { ...start, question: q("sorting") })).toContain(
      "not in the plan",
    );
    const two = q("halving", 1, { kind: "mcq", options: ["a", "b"], answerIndex: 0 });
    expect(refuseTurn([], [], T, { ...start, question: two })).toContain("3 to 5 options");
    const noAnswer = q("halving", 1, { kind: "mcq", options: ["a", "b", "c"] });
    expect(refuseTurn([], [], T, { ...start, question: noAnswer })).toContain("answerIndex");
  });

  test("no grade on a multiple-choice reply; no explain during placement", () => {
    const mcqRow = rows([
      "placement",
      q("halving", 1, { kind: "mcq", options: ["a", "b", "c"], answerIndex: 0 }),
      said("A"),
      "correct",
    ]);
    expect(
      refuseTurn(PLAN, mcqRow, T, {
        turn: 2,
        grade: { verdict: "correct" },
        question: q("invariant"),
      }),
    ).toContain("multiple-choice");
    const freeRow = rows(["placement", q("halving"), said("idk")]);
    expect(
      refuseTurn(PLAN, freeRow, T, {
        turn: 2,
        explain: "halving means…",
        question: q("invariant"),
      }),
    ).toContain("placement");
    expect(
      refuseTurn(PLAN, freeRow, T, { turn: 2, explain: "", question: q("invariant") }),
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
    expect(refuseTurn(PLAN, leveled, T, explainBounds)).toContain("not allowed");
    expect(
      refuseTurn(PLAN, leveled, T, { ...explainBounds, grade: { verdict: "wrong" } }),
    ).toBeUndefined();
  });
});

// A course where every concept is at level 2 (placement right at 2, then one more right answer at 2).
const T2 = 2;
const atTarget = rows(
  ...PLAN.map((p) => ["placement", q(p.id, 2), said("a"), "correct"] as const),
  ...PLAN.map((p) => ["teach", q(p.id, 2), said("b"), "correct"] as const),
);
const finalQ = (concept: string, extra: Partial<Question> = {}) => q(concept, 2, extra);
const connect = finalQ("halving", { form: "connect" });

function append(base: TurnRow[], ...more: Omit<TurnRow, "n">[]): TurnRow[] {
  return [...base, ...more.map((r, i) => ({ ...r, n: base.length + i + 1 }))];
}

describe("the final test and the end of the course", () => {
  test("every concept at the target starts the final test; one question per concept, then connect", () => {
    expect(levelsOf(PLAN, atTarget, T2).map((c) => c.level)).toEqual([2, 2, 2, 2]);
    expect(phaseOf(PLAN, atTarget, T2)).toBe("final");
    expect(finalOf(PLAN, atTarget, T2)).toEqual({
      asked: 0,
      length: 5,
      left: ["halving", "invariant", "bounds", "complexity"],
    });
    const oneAsked = append(atTarget, {
      phase: "final",
      question: finalQ("halving"),
      reply: said("x"),
      verdict: "correct",
    });
    const next = { turn: oneAsked.length + 1, question: finalQ("halving") };
    expect(refuseTurn(PLAN, oneAsked, T2, next)).toContain("not covered yet");
    expect(refuseTurn(PLAN, oneAsked, T2, { ...next, question: finalQ("bounds") })).toBeUndefined();
    expect(
      refuseTurn(PLAN, oneAsked, T2, {
        ...next,
        explain: "a reminder",
        question: finalQ("bounds"),
      }),
    ).toContain("final test");
    const allAsked = append(
      atTarget,
      ...PLAN.map((p) => ({
        phase: "final" as const,
        question: finalQ(p.id),
        reply: said("x"),
        verdict: "correct" as const,
      })),
    );
    const last = { turn: allAsked.length + 1, question: finalQ("bounds") };
    expect(refuseTurn(PLAN, allAsked, T2, last)).toContain("form connect");
    expect(refuseTurn(PLAN, allAsked, T2, { ...last, question: connect })).toBeUndefined();
  });

  test("the run passes when the integrative answer is right too; the course is then done", () => {
    const run = append(
      atTarget,
      ...PLAN.map((p) => ({
        phase: "final" as const,
        question: finalQ(p.id),
        reply: said("x"),
        verdict: "correct" as const,
      })),
      { phase: "final", question: connect, reply: said("both") },
    );
    expect(endsIfCorrect(PLAN, run, T2)).toBe(true);
    const turn = { turn: run.length + 1 };
    expect(refuseTurn(PLAN, run, T2, turn)).toContain("grade the learner's reply");
    expect(refuseTurn(PLAN, run, T2, { ...turn, grade: { verdict: "correct" } })).toBeUndefined();
    expect(
      refuseTurn(PLAN, run, T2, {
        ...turn,
        grade: { verdict: "correct" },
        question: finalQ("bounds"),
      }),
    ).toContain("completes the course");
    expect(refuseTurn(PLAN, run, T2, { ...turn, grade: { verdict: "wrong" } })).toContain(
      "send the next question",
    );
    const passed = run.map((r) => (r.n === run.length ? { ...r, verdict: "correct" as const } : r));
    expect(phaseOf(PLAN, passed, T2)).toBe("done");
    expect(refuseTurn(PLAN, passed, T2, { turn: passed.length + 1 })).toContain("complete");
  });

  test("a final miss sends the course back to the teach loop, and the next run starts over", () => {
    const missed = append(
      atTarget,
      { phase: "final", question: finalQ("halving"), reply: said("x"), verdict: "correct" },
      { phase: "final", question: finalQ("bounds"), reply: said("y"), verdict: "wrong" },
    );
    expect(levelsOf(PLAN, missed, T2).find((c) => c.id === "bounds")?.level).toBe(1);
    expect(phaseOf(PLAN, missed, T2)).toBe("teach");
    expect(finalOf(PLAN, missed, T2).asked).toBe(0);
    const reLearned = append(
      missed,
      { phase: "teach", question: q("bounds", 2), reply: said("a"), verdict: "correct" },
      { phase: "teach", question: q("bounds", 2), reply: said("b"), verdict: "correct" },
    );
    expect(phaseOf(PLAN, reLearned, T2)).toBe("final");
    expect(finalOf(PLAN, reLearned, T2).left).toHaveLength(4);
  });

  test("a review miss after the course is done reopens it", () => {
    const done = append(
      atTarget,
      ...[...PLAN.map((p) => finalQ(p.id)), connect].map((question) => ({
        phase: "final" as const,
        question,
        reply: said("x"),
        verdict: "correct" as const,
      })),
    );
    expect(phaseOf(PLAN, done, T2)).toBe("done");
    const reviewMiss = append(done, {
      phase: "review",
      question: q("invariant", 2),
      reply: said("?"),
      verdict: "wrong",
      retestOf: 6,
    });
    expect(phaseOf(PLAN, reviewMiss, T2)).toBe("teach");
  });
});

describe("cards and re-tests (spec 12 §6.5)", () => {
  test("review rows are not part of the lesson: they never owe or block a tutor turn", () => {
    const open = rows(["teach", q("halving")]);
    const reviewed = append(open, {
      phase: "review",
      question: q("bounds"),
      reply: said("x"),
      verdict: "correct",
      retestOf: 1,
    });
    expect(turnOwed(reviewed)).toBe(false);
  });

  test("an unprompted check on a tutor question makes a card; a prompted one or a re-test does not", () => {
    const r = rows(
      ["teach", q("halving"), said("a"), "correct"],
      ["teach", q("bounds"), said("a"), "correct", "an explanation"],
    );
    expect(makesCard(r, 1)).toBe(true);
    expect(makesCard(r, 2)).toBe(false);
    const retest = append(r, {
      phase: "teach",
      question: q("halving"),
      reply: said("a"),
      verdict: "correct",
      retestOf: 1,
    });
    expect(makesCard(retest, 3)).toBe(false);
  });

  test("after RETEST_EVERY teach questions the app re-tests a card on another concept, a missed one first", () => {
    const mcq = (concept: string) =>
      q(concept, 1, { kind: "mcq", options: ["a", "b", "c"], answerIndex: 0 });
    const base = rows(
      ...PLAN.map((p) => ["placement", mcq(p.id), said("B"), "wrong"] as const),
      ...Array.from(
        { length: RETEST_EVERY },
        () => ["teach", mcq("halving"), said("A"), "correct"] as const,
      ),
    ).map((r) => (r.phase === "placement" ? { ...r, dueMs: 100 + r.n } : r));
    expect(retestCard(PLAN, base.slice(0, -1), T)).toBeUndefined();
    const pick = retestCard(PLAN, base, T);
    expect(pick?.question.concept).not.toBe("halving");
    expect(pick?.n).toBe(2);
    // A typed answer waits for the tutor's grade: no re-test in front of it.
    const typed = append(base.slice(0, -1), {
      phase: "teach",
      question: q("halving"),
      reply: said("x"),
    });
    expect(retestCard(PLAN, typed, T)).toBeUndefined();
  });

  test("the weakest areas are the concepts with the most misses, with their misconceptions", () => {
    const r = rows(
      ["teach", q("bounds"), said("a"), "wrong"],
      ["teach", q("bounds"), said("b"), "partial"],
      ["teach", q("halving"), said("c"), "wrong"],
      ["teach", q("invariant"), said("d"), "correct"],
    ).map((row) => (row.n === 1 ? { ...row, misconception: "hi = mid" } : row));
    expect(weakestOf(PLAN, r)).toEqual([
      { id: "bounds", label: "lo and hi updates", misses: 2, misconceptions: ["hi = mid"] },
      { id: "halving", label: "rule out half", misses: 1, misconceptions: [] },
    ]);
  });
});

import { describe, expect, test } from "bun:test";
import type { CodeTask, PlanEntry, Question, Reply, TestRun, Verdict } from "@tuitor/schemas";
import {
  cardsOf,
  checksOf,
  endsIfCorrect,
  explainAllowed,
  finalOf,
  gradeChoice,
  gradeCode,
  gradeReply,
  levelChanges,
  levelOf,
  levelsOf,
  makesCard,
  phaseOf,
  placementLength,
  RETEST_EVERY,
  type RunTests,
  refuseTurn,
  retestAfterGrade,
  retestCard,
  retestCardAfterGrade,
  stepsAllowed,
  type TurnRow,
  testRunOf,
  trackConceptsOf,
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
  const kind = extra.kind ?? "free";
  return {
    concept,
    targetLevel,
    form: "recall",
    kind,
    text: `question on ${concept}`,
    ...(kind === "free" ? { rubric: ["states the key idea", "explains why it works"] } : {}),
    modelAnswer: "x",
    ...extra,
  };
}

const ev = (quote: string, ok = true) => ({
  matched: ok ? ["states the key idea"] : [],
  missing: ok ? [] : ["explains why it works"],
  quote,
});

const said = (text: string): Reply => ({ kind: "text", text });
const codeReply = (passed: boolean[]): Reply => ({ kind: "code", code: "x", run: { passed } });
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

  test("start → teach → capstone (no forced 3-5 MCQ placement test)", () => {
    expect(phaseOf([], [], T)).toBe("start");
    expect(phaseOf(PLAN, [], T)).toBe("teach");
    expect(phaseOf(PLAN, placementDone.slice(0, 3), T)).toBe("teach");
    expect(phaseOf(PLAN, placementDone, T)).toBe("teach");
  });

  test("a turn is owed when there is none, or the last question has a reply", () => {
    expect(turnOwed([])).toBe(true);
    expect(turnOwed(rows(["placement", q("halving")]))).toBe(false);
    expect(turnOwed(rows(["placement", q("halving"), said("x")]))).toBe(true);
  });
});

describe("levels from checks (spec 12 §6.4)", () => {
  test("one unprompted check gives provisional L?; two correct (one unprompted) confirms solid L", () => {
    const one = checksOf(rows(["teach", q("halving", 2), said("a"), "correct"]));
    expect(levelOf(one, T)).toEqual({ level: 0, provisional: 2 });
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

  test("at target 5, a concept at level 4 shows the forms that level 5 still needs, since its last drop", () => {
    const left = (r: TurnRow[], target = 5) =>
      trackConceptsOf(PLAN, r, target).find((c) => c.id === "halving")?.formsLeft;
    const edges = rows(
      ["teach", q("halving", 5, { form: "edge" }), said("a"), "correct"],
      ["teach", q("halving", 5, { form: "edge" }), said("b"), "correct"],
    );
    expect(left(edges)).toEqual(["explain"]);
    expect(left(edges, 4)).toBeUndefined();
    const both = rows(
      ["teach", q("halving", 5, { form: "edge" }), said("a"), "correct"],
      ["teach", q("halving", 5, { form: "explain" }), said("b"), "correct"],
      ["teach", q("halving", 5, { form: "edge" }), said("c"), "wrong"],
    );
    expect(trackConceptsOf(PLAN, both, 5)[0]).toEqual({
      id: "halving",
      label: "rule out half",
      level: 5,
    });
    const dropped = [...both];
    dropped[2] = { ...(dropped[2] as TurnRow), retestOf: 1 };
    expect(trackConceptsOf(PLAN, dropped, 5)[0]?.level).toBe(4);
    expect(left(dropped)).toEqual(["edge", "explain"]);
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

  test("a right re-test or review never raises a level: a repeat can only lower one", () => {
    // Live case 1: a placement answer at 4, then a right review of that card. The review is not the
    // second Check level 4 needs, so the level stays provisional.
    const placedThenReviewed = rows(
      ["placement", q("complexity", 4), said("a"), "correct"],
      ["review", q("complexity", 4), said("a"), "correct"],
    );
    placedThenReviewed[1] = { ...(placedThenReviewed[1] as TurnRow), retestOf: 1 };
    expect(levelOf(checksOf(placedThenReviewed), T)).toEqual({ level: 0, provisional: 4 });
    // Live case 2: level 2 from two teach answers, then a right re-test and a right review of a level-4
    // card did not reach 4.
    const repeats = rows(
      ["teach", q("halving", 2), said("a"), "correct"],
      ["teach", q("halving", 4), said("b"), "correct"],
      ["teach", q("halving", 4), said("c"), "correct"],
      ["review", q("halving", 4), said("d"), "correct"],
    );
    repeats[2] = { ...(repeats[2] as TurnRow), retestOf: 2 };
    repeats[3] = { ...(repeats[3] as TurnRow), retestOf: 2 };
    expect(levelOf(checksOf(repeats.slice(0, 2)), T).level).toBe(2);
    expect(levelOf(checksOf(repeats), T).level).toBe(2);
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

describe("explain allowance (Teach-First open-ended engine)", () => {
  test("teaching is always allowed during teach, and disallowed in capstone/done", () => {
    expect(explainAllowed(PLAN, [], T)).toEqual(["halving", "invariant", "bounds", "complexity"]);
    expect(explainAllowed(PLAN, placementDone, T)).toEqual([
      "halving",
      "invariant",
      "bounds",
      "complexity",
    ]);
    // Unfinished concepts with stale completed=true reopen into teach, so explain is allowed.
    expect(explainAllowed(PLAN, placementDone, T, true)).toEqual([
      "halving",
      "invariant",
      "bounds",
      "complexity",
    ]);
    expect(explainAllowed(PLAN, atTarget, T2)).toEqual([]);
    expect(explainAllowed(PLAN, atTarget, T2, true)).toEqual([]);
  });

  test("pure teach turn mechanically marks the following check on that concept as prompted", () => {
    const withTeach: TurnRow[] = [
      {
        n: 1,
        phase: "teach",
        turnKind: "teach",
        concept: "halving",
        explain: "Halving discards half each step.",
      },
      {
        n: 2,
        phase: "teach",
        turnKind: "check",
        concept: "halving",
        question: q("halving", 2),
        reply: said("a"),
        verdict: "correct",
      },
      {
        n: 3,
        phase: "teach",
        turnKind: "check",
        concept: "halving",
        question: q("halving", 2),
        reply: said("b"),
        verdict: "correct",
      },
    ];
    const checks = checksOf(withTeach);
    expect(checks.map((c) => c.prompted)).toEqual([true, false]);
    expect(levelOf(checks, T)).toEqual({ level: 2 });
  });
});

describe("a question with its solution in steps (spec 13 R2–R8)", () => {
  const steps = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `do part ${i + 1}` }));
  const problem = (concept: string, n = 3) =>
    q(concept, 3, { steps: steps(n), modelAnswer: "[2, 3]" });
  // Each earlier solution as [verdict, steps opened], then the open question with `n` steps.
  const allowedAfter = (before: [Verdict | "tellMe", number][], n = 3, over = {}) => {
    const all: TurnRow[] = before.map(([verdict, stepsSeen], i) => ({
      n: i + 1,
      phase: "teach",
      question: problem("bounds"),
      stepsSeen,
      ...(verdict === "tellMe" ? { reply: tellMe } : { reply: said("a"), verdict }),
    }));
    const open: TurnRow = {
      n: before.length + 1,
      phase: "teach",
      question: problem("bounds", n),
      ...over,
    };
    return stepsAllowed([...all, open], open);
  };

  test("the learner does the last step first, then twice as many after a right answer, half after a miss", () => {
    expect(allowedAfter([])).toBe(2);
    expect(allowedAfter([["correct", 2]])).toBe(1);
    expect(
      allowedAfter([
        ["correct", 2],
        ["correct", 1],
      ]),
    ).toBe(0);
    expect(
      allowedAfter([
        ["correct", 2],
        ["wrong", 1],
      ]),
    ).toBe(2);
    expect(
      allowedAfter([
        ["correct", 2],
        ["partial", 1],
      ]),
    ).toBe(2);
    expect(
      allowedAfter([
        ["correct", 2],
        ["tellMe", 1],
      ]),
    ).toBe(2);
    expect(allowedAfter([["wrong", 2]])).toBe(2);
  });

  test("a learner who opened no step did it all alone, so a right answer opens none the next time", () => {
    expect(allowedAfter([["correct", 0]])).toBe(0);
    expect(allowedAfter([["wrong", 0]])).toBe(2);
  });

  test("the part counts steps, so a longer solution opens more of them", () => {
    expect(allowedAfter([], 6)).toBe(5);
    expect(allowedAfter([["correct", 2]], 6)).toBe(4);
  });

  test("another concept, a question with no steps and a re-test do not change the part", () => {
    const open: TurnRow = { n: 9, phase: "teach", question: problem("bounds") };
    const other = rows(["teach", problem("halving"), said("a"), "correct"]);
    const plain = rows(["teach", q("bounds", 3), said("a"), "correct"]);
    const again = rows(["teach", problem("bounds"), said("a"), "correct"]);
    for (const r of again) r.retestOf = 1;
    for (const before of [other, plain, again])
      expect(stepsAllowed([...before, open], open)).toBe(2);
  });

  test("a step that gives the answer away stays closed, and the steps after it", () => {
    const allowed = (modelAnswer: string, ...texts: string[]) => {
      const question = q("bounds", 3, { steps: texts.map((text) => ({ text })), modelAnswer });
      return allowedAfter([], 3, { question });
    };
    expect(allowed("[2, 3]", "Append it.", "Swap: [2,3].", "No more swaps.", "Done.")).toBe(1);
    expect(allowed("[2, 3]", "It is [2, 3]. Now check it.", "Done.", "Done.")).toBe(0);
    expect(allowed("[2, 3]", "Append it.", "Swap.", "The result is [2, 3].")).toBe(2);
    expect(allowed("O(log n)", "Halve it.", "So it is o(log n)", "Done.")).toBe(1);
    expect(allowed("x = -3", "x + 3 = 0.", "x=-3", "Check it.")).toBe(1);
    expect(allowed("5", "A is 2 + 5 = 7 and C is 3.", "A is 3 + 2.", "A is 5.")).toBe(2);
    expect(allowed("3", "13 - 10 = x3 - 13", "It is 3.5.", "x = 3")).toBe(2);
  });

  test("a re-test and a question outside the teach phase open none", () => {
    expect(allowedAfter([], 3, { retestOf: 1 })).toBe(0);
    expect(allowedAfter([], 3, { phase: "review" })).toBe(0);
  });

  test("an opened step prompts the check: no card, and no level from it alone", () => {
    const opened = rows(["teach", problem("bounds"), said("a"), "correct"]);
    const alone = rows(["teach", problem("bounds"), said("a"), "correct"]);
    for (const r of opened) r.stepsSeen = 1;
    expect([checksOf(opened)[0]?.prompted, makesCard(opened, 1)]).toEqual([true, false]);
    expect([checksOf(alone)[0]?.prompted, makesCard(alone, 1)]).toEqual([false, true]);
  });

  test("steps belong to a free question of the teach phase; two of them can have a picture", () => {
    const ask = (rs: TurnRow[], question: Question) =>
      refuseTurn(PLAN, rs, T, { turn: rs.length + 1, question });
    expect(ask(placementDone, problem("bounds"))).toBeUndefined();
    const inFinal = append(atTarget, {
      phase: "final",
      question: finalQ("halving"),
      reply: said("x"),
      verdict: "correct",
    });
    expect(
      refuseTurn(PLAN, inFinal, T2, { turn: inFinal.length + 1, question: problem("bounds") }),
    ).toContain("only in the teach phase");
    const options = { kind: "mcq" as const, options: ["a", "b", "c"], answerIndex: 0 };
    expect(ask(placementDone, { ...problem("bounds"), ...options })).toContain("has no steps");
    const drawn = (count: number, to = 1) => {
      const edges = [{ from: 0, to }];
      const nodes = ["8", "3"];
      const picture = { kind: "graph" as const, caption: "a tree", directed: false, nodes, edges };
      const drawnSteps = steps(3).map((s, i) => (i < count ? { ...s, picture } : s));
      return { ...problem("bounds"), steps: drawnSteps };
    };
    expect(ask(placementDone, drawn(2))).toBeUndefined();
    expect(ask(placementDone, drawn(3))).toContain("at most 2 steps");
    expect(ask(placementDone, drawn(1, 2))).toContain("names a node that is not there");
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

  // The right option is the first one; the typed text picks it.
  test.each([
    ["O(log n)", ["O(log n)", "O(1)", "O(n)"]],
    ["It halves the range.", ["It halves the range.", "It sorts it.", "Nothing."]],
    ["one thing.", ["one thing", "another thing", "none of them"]],
    ["3.", ["3", "4", "5", "2", "1"]],
    ["3)", ["3", "4", "5", "2", "1"]],
    ["5.", ["5", "4", "6"]],
    ["b)", ["b", "a", "c"]],
  ])("%p is the text of an option, with or without its last character", (typed, options) => {
    expect(gradeChoice({ ...mcq, options, answerIndex: 0 }, typed)).toBe("correct");
  });

  test("anything else is a message to the tutor, not an answer", () => {
    expect(gradeChoice(mcq, "why is it not 4?")).toBeUndefined();
    expect(gradeChoice(mcq, "D")).toBeUndefined();
  });
});

describe("the daemon grades code by its tests", () => {
  test("every test passes → correct, some → partial, none → wrong", () => {
    expect(gradeCode({ passed: [true, true] })).toBe("correct");
    expect(gradeCode({ passed: [true, false] })).toBe("partial");
    expect(gradeCode({ passed: [false, false], error: "SyntaxError" })).toBe("wrong");
  });

  test("the test run is read off the program's value; a run that failed fails every test", () => {
    expect(testRunOf({ ok: true, value: "[true,false]" }, 2)).toEqual({ passed: [true, false] });
    expect(
      testRunOf({ ok: true, value: '{"p":[true,false],"e":[null,"Error: boom"]}' }, 2),
    ).toEqual({
      passed: [true, false],
      errors: [null, "Error: boom"],
    });
    expect(testRunOf({ ok: false, error: "interrupted" }, 2)).toEqual({
      passed: [false, false],
      error: "interrupted",
    });
    // Code that empties or replaces the result cannot pass: the count must match.
    expect(testRunOf({ ok: true, value: "[true]" }, 2).passed).toEqual([false, false]);
    expect(testRunOf({ ok: true, value: "yes" }, 1).error).toBe("the tests did not finish");
  });
});

describe("gradeReply — the daemon's verdict on a reply to the open question", () => {
  const mcq = q("halving", 1, { kind: "mcq", options: ["a", "b", "c"], answerIndex: 0 });
  const task: CodeTask = { language: "js", starter: "", tests: ["f() === 1", "f(2) === 2"] };
  const code = q("halving", 1, { kind: "code", code: task });
  const row = (question: Question, extra: Partial<TurnRow> = {}): TurnRow => ({
    n: 1,
    phase: "teach",
    question,
    ...extra,
  });

  test("an option or code is graded; any natural typed question on MCQ or code routes as side clarification without refusing", () => {
    expect(gradeReply(row(mcq), said("A"))).toEqual({ verdict: "correct" });
    expect(gradeReply(row(mcq), said("why?"))).toEqual({ side: true });
    expect(gradeReply(row(code), codeReply([true, false]))).toEqual({ verdict: "partial" });
    expect(gradeReply(row(code), said("I am stuck"))).toEqual({ side: true });
    expect(gradeReply(row(q("halving")), said("an answer"))).toEqual({});
  });

  test("re-test, capstone, and final refuse non-option side questions; teach routes them to side", () => {
    const final = { phase: "final" as const };
    const capstone = { phase: "capstone" as const };
    const retest = { retestOf: 3 };
    expect(gradeReply(row(mcq, final), said("why?"))).toHaveProperty("refuse");
    expect(gradeReply(row(mcq, retest), said("why?"))).toHaveProperty("refuse");
    expect(gradeReply(row(mcq, capstone), said("why?"))).toHaveProperty("refuse");
    expect(gradeReply(row(code, retest), said("I am stuck"))).toHaveProperty("refuse");
    expect(gradeReply(row(code, capstone), said("I am stuck"))).toHaveProperty("refuse");
    expect(gradeReply(row(code, retest), tellMe)).toEqual({ verdict: "wrong" });
    expect(gradeReply(row(mcq, capstone), tellMe)).toEqual({ verdict: "wrong" });
    // Explicit wrap-up request on capstone records cleanly so the tutor can close the course.
    expect(gradeReply(row(mcq, capstone), said("I'm done"))).toEqual({});
    expect(gradeReply(row(mcq, { phase: "placement" }), said("I multiply Q and K"))).toEqual({
      side: true,
    });
    expect(gradeReply(row(mcq, { phase: "placement" }), tellMe)).toEqual({});
    expect(gradeReply(row(q("halving"), final), said("an answer"))).toEqual({});
  });
});

describe("refuseTurn — the rules a model turn must pass", () => {
  const start = { turn: 1, plan: PLAN, question: q("halving") };

  test("a picture must be one that the app can draw", () => {
    const withEdge = (to: number) => {
      const picture = {
        kind: "graph" as const,
        caption: "a tree",
        directed: false,
        nodes: ["8", "3"],
        edges: [{ from: 0, to }],
      };
      return refuseTurn([], [], T, { ...start, question: q("halving", 1, { picture }) });
    };
    expect(withEdge(1)).toBeUndefined();
    expect(withEdge(2)).toContain("names a node that is not there");
  });

  test("a snippet's highlightLines must lie within its rendered line range", () => {
    const snippet = (highlightLines: number[]) => ({
      language: "python",
      filename: "attn.py",
      startLine: 10,
      highlightLines,
      code: "scores = q @ k.T\nweights = softmax(scores)",
    });
    expect(
      refuseTurn([], [], T, {
        ...start,
        question: q("halving", 1, { snippet: snippet([10, 11]) }),
      }),
    ).toBeUndefined();
    expect(
      refuseTurn([], [], T, { ...start, question: q("halving", 1, { snippet: snippet([12]) }) }),
    ).toContain("highlightLine 12 is outside");
    expect(
      refuseTurn([], [], T, { ...start, question: q("halving", 1, { snippet: snippet([9]) }) }),
    ).toContain("highlightLine 9 is outside");
  });

  test("sourceRef validates path, bounds, and highlightLines against attached track sources", () => {
    const sources = [
      {
        path: "attn.py",
        language: "python",
        content: "def sdpa(q, k, v):\n    scores = q @ k.T\n    return softmax(scores) @ v",
      },
    ];
    const withRef = (sourceRef: {
      path: string;
      startLine: number;
      endLine: number;
      highlightLines?: number[];
    }) =>
      refuseTurn(
        [],
        [],
        T,
        { ...start, question: q("halving", 1, { sourceRef }) },
        undefined,
        sources,
      );
    expect(
      withRef({ path: "attn.py", startLine: 2, endLine: 3, highlightLines: [2] }),
    ).toBeUndefined();
    expect(withRef({ path: "nope.py", startLine: 1, endLine: 2 })).toContain(
      "not in the course sources",
    );
    expect(withRef({ path: "attn.py", startLine: 1, endLine: 9 })).toContain("exceed");
    expect(withRef({ path: "attn.py", startLine: 3, endLine: 2 })).toContain("must be <=");
    expect(withRef({ path: "attn.py", startLine: 2, endLine: 3, highlightLines: [1] })).toContain(
      "outside the selected lines",
    );
    expect(
      refuseTurn([], [], T, {
        ...start,
        question: q("halving", 1, { sourceRef: { path: "attn.py", startLine: 1, endLine: 2 } }),
      }),
    ).toContain("attached source files");
  });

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

  test("a code question: tests that its model answer passes and its starter fails", () => {
    const task: CodeTask = {
      language: "js",
      starter: "function f() {}",
      tests: ["f() === 1", "f(2) === 2"],
    };
    const code = (extra: Partial<Question> = {}) =>
      q("halving", 1, { kind: "code", code: task, modelAnswer: "RIGHT", ...extra });
    // A fake sandbox: the model answer "RIGHT" passes, "HALF" passes one test, anything else none.
    const runs: string[] = [];
    const runTests: RunTests = (src): TestRun => {
      runs.push(src);
      if (src === "RIGHT") return { passed: [true, true] };
      if (src === "HALF") return { passed: [true, false] };
      if (src === "BROKEN") return { passed: [false, false], error: "SyntaxError" };
      return { passed: [false, false] };
    };
    const turn = (question: Question) => ({ ...start, question });
    expect(refuseTurn([], [], T, turn(code()), runTests)).toBeUndefined();
    expect(runs).toEqual(["RIGHT", "function f() {}"]);
    expect(refuseTurn([], [], T, turn(code({ modelAnswer: "HALF" })), runTests)).toContain(
      "it fails: f(2) === 2",
    );
    expect(refuseTurn([], [], T, turn(code({ modelAnswer: "BROKEN" })), runTests)).toContain(
      "did not run: SyntaxError",
    );
    const solved = code({ code: { ...task, starter: "RIGHT" } });
    expect(refuseTurn([], [], T, turn(solved), runTests)).toContain("already passes");
    expect(refuseTurn([], [], T, turn(code({ code: undefined })), runTests)).toContain(
      "needs code",
    );
    expect(refuseTurn([], [], T, turn(q("halving", 1, { code: task })), runTests)).toContain(
      "only a code question has code",
    );
    expect(
      refuseTurn([], [], T, turn(code({ options: ["a", "b", "c"], answerIndex: 0 })), runTests),
    ).toContain("a code question has no options");
    // The app grades code: the tutor may not.
    const answered = rows(["placement", code(), codeReply([true, true]), "correct"]);
    expect(
      refuseTurn(
        PLAN,
        answered,
        T,
        { turn: 2, grade: { verdict: "wrong" }, question: q("invariant") },
        runTests,
      ),
    ).toContain("the app already graded the last reply (correct)");
    // A message on a code question is not an answer: the tutor does not grade it either.
    const message = rows(["placement", code(), said("what is xs?")]);
    expect(
      refuseTurn(
        PLAN,
        message,
        T,
        { turn: 2, grade: { verdict: "wrong" }, question: q("invariant") },
        runTests,
      ),
    ).toContain("code question; the app runs its tests");
  });

  test("no grade on an app-graded reply; rubric + verified evidence, pure teach, clarify, and pivot rules", () => {
    const mcq = q("halving", 1, { kind: "mcq", options: ["a", "b", "c"], answerIndex: 0 });
    const grade = { turn: 2, grade: { verdict: "correct" as const }, question: q("invariant") };
    expect(refuseTurn(PLAN, rows(["teach", mcq, said("A"), "correct"]), T, grade)).toContain(
      "the app already graded the last reply (correct)",
    );
    expect(refuseTurn(PLAN, rows(["teach", mcq, said("why?")]), T, grade)).toContain(
      "multiple-choice",
    );
    // Free questions MUST lock a rubric before the learner answers.
    const noRubric = { ...q("halving"), rubric: undefined };
    expect(refuseTurn([], [], T, { turn: 1, plan: PLAN, question: noRubric })).toContain(
      "question.rubric",
    );
    // Pure teach turn on turn 1 (with explain + explainConcept, no forced question!) succeeds!
    expect(
      refuseTurn([], [], T, {
        turn: 1,
        plan: PLAN,
        explain: "Binary search halves the sorted search interval at each comparison.",
        explainConcept: "halving",
      }),
    ).toBeUndefined();
    // Grading a rubric question requires verified quoted evidence from the learner's reply.
    const freeRow = rows(["teach", q("halving"), said("it discards half the sorted array")]);
    expect(
      refuseTurn(PLAN, freeRow, T, {
        turn: 2,
        grade: { verdict: "correct" },
        question: q("invariant"),
      }),
    ).toContain("grade.evidence");
    expect(
      refuseTurn(PLAN, freeRow, T, {
        turn: 2,
        grade: { verdict: "correct", evidence: ev("completely fabricated unrelated quote") },
        question: q("invariant"),
      }),
    ).toContain("does not match words in the learner's reply");
    expect(
      refuseTurn(PLAN, freeRow, T, {
        turn: 2,
        grade: { verdict: "correct", evidence: ev("discards half the sorted array") },
        question: q("invariant"),
      }),
    ).toBeUndefined();
    // #13 preserved: omitting grade without clarify/pivot is refused.
    expect(refuseTurn(PLAN, freeRow, T, { turn: 2, question: q("invariant") })).toContain(
      "reply to the open check has no grade",
    );
    // replyAction 'clarify' answers in place and keeps the open check open.
    expect(
      refuseTurn(PLAN, freeRow, T, {
        turn: 2,
        replyAction: "clarify",
        explain: "Sorted order lets you rule out one half safely.",
      }),
    ).toBeUndefined();
    expect(
      refuseTurn(PLAN, freeRow, T, {
        turn: 2,
        replyAction: "clarify",
        explain: "Answer.",
        question: q("invariant"),
      }),
    ).toContain("leave question out");
    // replyAction 'pivot' dismisses an unattempted open check without penalty.
    expect(
      refuseTurn(PLAN, freeRow, T, {
        turn: 2,
        replyAction: "pivot",
        explain: "Sure, let's jump to bounds.",
        explainConcept: "bounds",
      }),
    ).toBeUndefined();
  });
});

// A course where every concept is at level 2 (two right checks each).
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

describe("optional capstone synthesis and course completion", () => {
  test("reaching target enters capstone; tutor cannot close unprompted, must ask unassisted synthesis check unless learner wraps up", () => {
    expect(levelsOf(PLAN, atTarget, T2).map((c) => c.level)).toEqual([2, 2, 2, 2]);
    expect(phaseOf(PLAN, atTarget, T2)).toBe("capstone");
    expect(explainAllowed(PLAN, atTarget, T2)).toEqual([]);
    // Unprompted completeCourse without learner request is REFUSED!
    expect(
      refuseTurn(PLAN, atTarget, T2, {
        turn: atTarget.length + 1,
        completeCourse: true,
        explain: "All concepts mastered — nice work!",
        explainConcept: "halving",
      }),
    ).toContain("cannot end the course without a capstone check");
    // Teaching/explain on a capstone question turn is REFUSED!
    expect(
      refuseTurn(PLAN, atTarget, T2, {
        turn: atTarget.length + 1,
        explain: "Quick hint before your synthesis check.",
        question: connect,
      }),
    ).toContain("no teaching during the capstone check");
    // Pure teach without a question in capstone is REFUSED!
    expect(
      refuseTurn(PLAN, atTarget, T2, {
        turn: atTarget.length + 1,
        explain: "Recap",
        explainConcept: "halving",
      }),
    ).toContain("capstone requires one unassisted synthesis question");
    // Explicit learner wrap-up request DOES allow completeCourse!
    expect(
      refuseTurn(
        PLAN,
        atTarget,
        T2,
        {
          turn: atTarget.length + 1,
          completeCourse: true,
          explain: "All concepts mastered — nice work!",
          explainConcept: "halving",
        },
        undefined,
        [],
        false,
        ["I'm done, wrap up the course"],
      ),
    ).toBeUndefined();

    // Unassisted capstone check -> right answer finishes course AND allows closing explain!
    const capPending = append(atTarget, {
      phase: "capstone",
      question: connect,
      reply: said("both concepts join here"),
    });
    expect(endsIfCorrect(PLAN, capPending, T2)).toBe(true);
    expect(
      refuseTurn(PLAN, capPending, T2, {
        turn: capPending.length + 1,
        grade: { verdict: "correct", evidence: ev("both concepts join here") },
        explain: "Great synthesis connecting both ideas!",
      }),
    ).toBeUndefined();
    // Learner replying "I'm done" to an open capstone check allows early completion cleanly.
    const capWrap = append(atTarget, {
      phase: "capstone",
      question: connect,
      reply: said("I'm done"),
    });
    expect(
      refuseTurn(PLAN, capWrap, T2, {
        turn: capWrap.length + 1,
        completeCourse: true,
        explain: "Wrapping up — great progress!",
      }),
    ).toBeUndefined();

    const capDone = capPending.map((r) =>
      r.n === capPending.length ? { ...r, verdict: "correct" as const } : r,
    );
    expect(phaseOf(PLAN, capDone, T2)).toBe("done");
    expect(refuseTurn(PLAN, capDone, T2, { turn: capDone.length + 1 })).toContain("complete");

    // Reopening a completed course: raising target (--mastery) OR a missed review reopens to teach,
    // even when `completed = true`!
    expect(phaseOf(PLAN, capDone, T2 + 1, true)).toBe("teach");
    const reviewMissOnCap = append(capDone, {
      phase: "review",
      question: q("invariant", 2),
      reply: said("?"),
      verdict: "wrong",
      retestOf: 6,
    });
    expect(phaseOf(PLAN, reviewMissOnCap, T2, true)).toBe("teach");
    // Closing note at end of completed course still allows `turnOwed` once reopened!
    const withClosing = append(capDone, {
      phase: "capstone",
      turnKind: "closing",
      concept: "halving",
      explain: "Great finish!",
    });
    expect(phaseOf(PLAN, withClosing, T2, true)).toBe("done");
    expect(turnOwed(withClosing)).toBe(true);
  });

  test("explaining concept A while asking about B still marks the next check on A as prompted", () => {
    const crossExplain: TurnRow[] = [
      {
        n: 1,
        phase: "teach",
        concept: "bounds",
        explainConcept: "halving",
        explain: "Halving discards half the sorted array on every step.",
        question: q("bounds", 1),
        reply: said("lo = mid + 1"),
        verdict: "correct",
      },
      {
        n: 2,
        phase: "teach",
        concept: "halving",
        question: q("halving", 1),
        reply: said("discards half"),
        verdict: "correct",
      },
    ];
    const checks = checksOf(crossExplain);
    expect(checks.find((c) => c.concept === "halving")?.prompted).toBe(true);
    expect(checks.find((c) => c.concept === "bounds")?.prompted).toBe(true);
  });

  test("a capstone miss drops that concept below target back into teach", () => {
    const missed = append(atTarget, {
      phase: "capstone",
      question: finalQ("bounds"),
      reply: said("y"),
      verdict: "wrong",
    });
    expect(levelsOf(PLAN, missed, T2).find((c) => c.id === "bounds")?.level).toBe(1);
    expect(phaseOf(PLAN, missed, T2)).toBe("teach");
    const reLearned = append(
      missed,
      { phase: "teach", question: q("bounds", 2), reply: said("a"), verdict: "correct" },
      { phase: "teach", question: q("bounds", 2), reply: said("b"), verdict: "correct" },
    );
    expect(phaseOf(PLAN, reLearned, T2)).toBe("capstone");
  });

  test("legacy final runs still validate and a review miss reopens a completed course", () => {
    const oneAsked = append(atTarget, {
      phase: "final",
      question: finalQ("halving"),
      reply: said("x"),
      verdict: "correct",
    });
    expect(phaseOf(PLAN, oneAsked, T2)).toBe("final");
    expect(finalOf(PLAN, oneAsked, T2).left).toEqual(["invariant", "bounds", "complexity"]);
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

  test("a concept keeps its two hardest cards, the newest first, and each one the learner missed", () => {
    const card = (concept: string, level: number, verdict: Verdict = "correct") => ({
      phase: "teach" as const,
      question: q(concept, level),
      reply: said("a"),
      verdict,
      dueMs: 100,
    });
    const repeat = (of: number, verdict: Verdict) => ({
      ...card("halving", 1, verdict),
      phase: "review" as const,
      retestOf: of,
      dueMs: undefined,
    });
    const kept = (...more: Omit<TurnRow, "n">[]) =>
      cardsOf(append([], ...more))
        .map((c) => c.n)
        .sort((a, b) => a - b);
    const lesson = [
      card("halving", 1),
      card("halving", 1, "wrong"),
      card("halving", 3),
      card("halving", 2),
      card("halving", 3),
      card("bounds", 1),
    ];
    expect(kept(...lesson)).toEqual([2, 3, 5, 6]);
    expect(kept(...lesson, card("halving", 3))).toEqual([2, 5, 6, 7]);
    expect(kept(...lesson, repeat(4, "partial"), repeat(4, "correct"))).toEqual([2, 3, 4, 5, 6]);
    expect(kept(...lesson, { ...card("halving", 4), dueMs: undefined })).toEqual([2, 3, 5, 6]);
  });

  test("after RETEST_EVERY teach questions the app re-tests a card on another concept it taught, a missed one first", () => {
    const mcq = (concept: string) =>
      q(concept, 1, { kind: "mcq", options: ["a", "b", "c"], answerIndex: 0 });
    const lesson = (first: string) =>
      rows(
        ...PLAN.map((p) => ["placement", mcq(p.id), said("B"), "wrong"] as const),
        ...Array.from(
          { length: RETEST_EVERY },
          (_, i) => ["teach", mcq(i === 0 ? first : "halving"), said("A"), "correct"] as const,
        ),
      ).map((r) => (r.phase === "placement" ? { ...r, dueMs: 100 + r.n } : r));
    expect(retestCard(PLAN, lesson("halving"), T)).toBeUndefined();
    const base = lesson("bounds");
    expect(retestCard(PLAN, base.slice(0, -1), T)).toBeUndefined();
    const pick = retestCard(PLAN, base, T);
    expect(pick?.n).toBe(3);
    // Code is graded by the app too: a re-test follows it.
    const coded = append(base.slice(0, -1), {
      phase: "teach",
      question: q("halving", 1, {
        kind: "code",
        code: { language: "js", starter: "", tests: ["true"] },
      }),
      reply: { kind: "code", code: "x", run: { passed: [true] } },
      verdict: "correct",
    });
    expect(retestCard(PLAN, coded, T)?.n).toBe(3);
    // A typed answer waits for the tutor's grade: no re-test in front of it, but it triggers after grade.
    const typed = append(base.slice(0, -1), {
      phase: "teach",
      question: q("halving"),
      reply: said("x"),
    });
    expect(retestCard(PLAN, typed, T)).toBeUndefined();
    expect(retestAfterGrade(PLAN, typed, T)).toBe(true);
    const graded = typed.map((r, i) =>
      i === typed.length - 1 ? { ...r, verdict: "correct" as const } : r,
    );
    expect(retestCardAfterGrade(PLAN, graded, T)?.n).toBe(3);
    expect(
      refuseTurn(PLAN, typed, T, {
        turn: typed.length + 1,
        grade: { verdict: "correct", evidence: ev("x") },
      }),
    ).toBeUndefined();
    expect(
      refuseTurn(PLAN, typed, T, {
        turn: typed.length + 1,
        grade: { verdict: "correct", evidence: ev("x") },
        question: q("bounds"),
      }),
    ).toContain("re-test is due");
  });

  test("a re-test asks the hardest card of the concept that was not asked again yet", () => {
    const right = (concept: string, level: number, extra: Partial<Omit<TurnRow, "n">> = {}) => ({
      phase: "teach" as const,
      question: q(concept, level),
      reply: said("a"),
      verdict: "correct" as const,
      dueMs: level * 1_000,
      ...extra,
    });
    const last = right("halving", 1, {
      question: q("halving", 1, { kind: "mcq", options: ["a", "b", "c"], answerIndex: 0 }),
      reply: said("A"),
    });
    const lesson = [
      right("bounds", 1, { phase: "placement" }),
      ...["halving", "invariant", "complexity"].map((c) => right(c, 1, { phase: "placement" })),
      right("bounds", 2),
      right("bounds", 3),
      ...["invariant", "complexity", "halving"].map((c) => right(c, 2)),
    ];
    const first = append([], ...lesson, last);
    expect(retestCard(PLAN, first, T)?.n).toBe(6);
    const again = append(
      [],
      ...lesson,
      right("bounds", 3, { retestOf: 6, dueMs: undefined }),
      ...["invariant", "complexity", "invariant", "complexity"].map((c) => right(c, 2)),
      last,
    );
    expect(retestCard(PLAN, again, T)?.n).toBe(5);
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

import { describe, expect, test } from "bun:test";
import {
  type DispatchResponse,
  type DueCard,
  type LiveOp,
  SkillMap,
  TrackState,
} from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { req } from "./helpers";

// The Socratic turn loop through Dispatch (spec 12 §6), with no model: the agent's moves are written
// out by hand. Covers the state the agent and the renderer read, the rules a turn must pass, the
// daemon-graded multiple choice, and the wake and the push each step makes.

const S = "sess:1";
const PLAN = [
  { id: "halving", label: "rule out half" },
  { id: "invariant", label: "target stays in range" },
  { id: "bounds", label: "lo and hi updates" },
  { id: "complexity", label: "why log n" },
];

function free(concept: string, targetLevel = 1, text = `q on ${concept}`) {
  return {
    concept,
    targetLevel,
    form: "recall" as const,
    kind: "free" as const,
    text,
    modelAnswer: "a",
  };
}

function setup(targetLevel?: number) {
  const d = new Dispatch(openDb(":memory:"));
  let t = 1_000;
  // `at` moves the clock forward to a later time (a review days after the lesson).
  const call = (
    method: string,
    params: unknown,
    caller: "agent" | "renderer" = "agent",
    at?: number,
  ) => {
    t = Math.max(t + 10, at ?? 0);
    return d.handle(req(method, params, t, `c${t}`, S, caller));
  };
  call(
    "learnTrack",
    {
      track: "track:bs",
      topic: "Binary search",
      session: S,
      posture: "teach",
      ...(targetLevel ? { targetLevel } : {}),
    },
    "renderer",
  );
  const digests: string[] = [];
  d.subscribe(S, (digest) => digests.push(digest.text));
  const ops: LiveOp[] = [];
  d.subscribeLive(S, (op) => ops.push(op));
  const state = () => TrackState.parse(okValue(call("trackState", {})));
  return { d, call, state, digests, ops };
}

function okValue(res: DispatchResponse): unknown {
  if (res.result.outcome !== "ok") throw new Error(JSON.stringify(res.result));
  return res.result.value;
}

function refusal(res: DispatchResponse): string {
  if (res.result.outcome !== "refusal")
    throw new Error(`not a refusal: ${JSON.stringify(res.result)}`);
  return res.result.refusal.reason;
}

describe("the Socratic loop through Dispatch", () => {
  test("a fresh Track starts owed, in the start phase", () => {
    const { state } = setup();
    expect(state()).toMatchObject({
      phase: "start",
      owed: true,
      turns: 0,
      posture: "teach",
      targetLevel: 4,
    });
  });

  test("plan + placement + teach: the record, the levels, the wake and the push", () => {
    const { call, state, digests, ops } = setup();
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving", 2) }));
    expect(state()).toMatchObject({ phase: "placement", owed: false, turns: 1 });
    expect(state().concepts.map((c) => c.id)).toEqual([
      "halving",
      "invariant",
      "bounds",
      "complexity",
    ]);
    expect(ops.at(-1)).toMatchObject({ type: "track", state: { turns: 1 } });

    okValue(call("answer", { kind: "text", text: "the left half" }, "renderer"));
    expect(digests.at(-1)).toBe("the left half");
    expect(state().owed).toBe(true);

    okValue(
      call("tutorTurn", {
        turn: 2,
        grade: { verdict: "correct" },
        question: {
          ...free("invariant"),
          kind: "mcq",
          options: ["in lo..hi", "anywhere", "at mid"],
          answerIndex: 0,
        },
      }),
    );
    // The daemon grades a multiple-choice reply itself.
    expect(okValue(call("answer", { kind: "text", text: "A" }, "renderer"))).toMatchObject({
      recorded: true,
      verdict: "correct",
    });
    okValue(call("tutorTurn", { turn: 3, question: free("bounds") }));
    okValue(call("answer", { kind: "tellMe" }, "renderer"));
    expect(state().phase).toBe("placement");
    okValue(call("tutorTurn", { turn: 4, question: free("complexity") }));
    okValue(call("answer", { kind: "text", text: "no idea" }, "renderer"));
    // The fourth placement reply (one per concept) ends placement: the next turn is a teach turn.
    const s = state();
    expect(s.phase).toBe("teach");
    expect(s.concepts.slice(0, 3)).toEqual([
      { id: "halving", label: "rule out half", level: 0, provisional: 2 },
      { id: "invariant", label: "target stays in range", level: 0, provisional: 1 },
      { id: "bounds", label: "lo and hi updates", level: 0 },
    ]);
    expect(s.explainAllowed).toEqual(["invariant", "bounds", "complexity"]);

    const taught = okValue(
      call("tutorTurn", {
        turn: 5,
        grade: { verdict: "wrong" },
        explain: "lo moves past mid when…",
        question: free("bounds"),
      }),
    ) as { changes: unknown[] };
    expect(taught.changes).toEqual([]);
    okValue(call("answer", { kind: "text", text: "lo = mid + 1" }, "renderer"));
    const graded = okValue(
      call("tutorTurn", { turn: 6, grade: { verdict: "correct" }, question: free("halving", 2) }),
    ) as { changes: unknown[] };
    // One correct, prompted check on bounds is not a level yet: no change line.
    expect(graded.changes).toEqual([]);
    okValue(call("answer", { kind: "text", text: "half is gone" }, "renderer"));
    const confirmed = okValue(
      call("tutorTurn", { turn: 7, grade: { verdict: "correct" }, question: free("halving", 3) }),
    ) as { changes: unknown[] };
    expect(confirmed.changes).toEqual([
      { concept: "halving", label: "rule out half", from: "2?", to: "2" },
    ]);
  });

  test("each push carries only what that write changed; an mcq verdict is pushed at once", () => {
    const { call, ops } = setup();
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving", 2) }));
    okValue(call("answer", { kind: "text", text: "half" }, "renderer"));
    okValue(
      call("tutorTurn", {
        turn: 2,
        grade: { verdict: "correct" },
        question: { ...free("invariant"), kind: "mcq", options: ["a", "b", "c"], answerIndex: 2 },
      }),
    );
    expect(ops.at(-1)).toMatchObject({
      type: "track",
      changes: [{ concept: "halving", from: "0", to: "2?" }],
    });
    okValue(call("answer", { kind: "text", text: "C" }, "renderer"));
    expect(ops.at(-1)).toMatchObject({
      type: "track",
      state: { exchanges: [{}, { verdict: "correct" }] },
      changes: [{ concept: "invariant", from: "0", to: "1?" }],
    });
    okValue(call("tutorTurn", { turn: 3, question: free("bounds") }));
    expect(ops.at(-1)).toMatchObject({ type: "track", changes: [] });
  });

  test("the rules refuse with a reason the model can act on", () => {
    const { call } = setup();
    expect(refusal(call("tutorTurn", { turn: 1, question: free("halving") }))).toContain("plan");
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving") }));
    expect(refusal(call("tutorTurn", { turn: 2, question: free("invariant") }))).toContain(
      "not replied",
    );
    okValue(call("answer", { kind: "text", text: "idk" }, "renderer"));
    expect(
      refusal(call("tutorTurn", { turn: 2, explain: "here is how", question: free("invariant") })),
    ).toContain("placement");
    expect(refusal(call("tutorTurn", { turn: 3, question: free("invariant") }))).toContain("not 3");
  });

  test("only the agent may send a tutor turn, and only the renderer may answer", () => {
    const { call } = setup();
    expect(
      refusal(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving") }, "renderer")),
    ).toBeTruthy();
    expect(refusal(call("answer", { kind: "text", text: "x" }, "agent"))).toBeTruthy();
  });

  test("an answer while the tutor owes a turn records nothing and wakes the tutor again", () => {
    const { call, state, digests } = setup();
    expect(okValue(call("answer", { kind: "text", text: "hello?" }, "renderer"))).toEqual({
      recorded: false,
    });
    expect(digests).toHaveLength(1);
    expect(state().turns).toBe(0);
  });

  test("a draft stays with the open code question until its reply; it is no answer and wakes nobody", () => {
    const { call, state, digests, ops } = setup();
    const code = {
      ...free("halving", 2),
      kind: "code" as const,
      code: { language: "js" as const, starter: "let x;", tests: ["x === 1"] },
      modelAnswer: "let x = 1;",
    };
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: code }));
    const pushed = ops.length;
    const save = (params: object, caller: "agent" | "renderer" = "renderer") =>
      call("saveDraft", params, caller);
    okValue(save({ turn: 1, code: "let x = 2;" }));
    expect(state()).toMatchObject({ owed: false, turns: 1, exchanges: [{ draft: "let x = 2;" }] });
    expect(state().exchanges[0]?.reply).toBeUndefined();
    expect([digests.length, ops.length]).toEqual([0, pushed]);

    expect(refusal(save({ turn: 2, code: "x" }))).toBe("question 2 is not the open question");
    expect(refusal(save({ turn: 1, code: "x" }, "agent"))).toContain("may not call saveDraft");
    expect(refusal(save({ turn: 1, code: "x".repeat(4001) }))).toBe(
      "malformed params: code: longer than 4000 characters",
    );
    expect(state().exchanges[0]?.draft).toBe("let x = 2;");
    okValue(save({ turn: 1 }));
    expect(state().exchanges[0]?.draft).toBeUndefined();

    okValue(save({ turn: 1, code: "let x = 3;" }));
    okValue(call("answer", { kind: "code", code: "let x = 1;" }, "renderer"));
    expect(state().exchanges[0]).toMatchObject({ verdict: "correct" });
    expect(state().exchanges[0]?.draft).toBeUndefined();
    expect(refusal(save({ turn: 1, code: "x" }))).toBe("question 1 is not the open question");
    okValue(call("tutorTurn", { turn: 2, question: free("invariant") }));
    expect(refusal(save({ turn: 2, code: "x" }))).toBe("question 2 is not a code question");
  });

  test("the learner opens steps of a solution: the daemon counts them, and the answer is prompted", () => {
    const { call, state, digests, ops } = setup();
    PLAN.forEach((p, i) => {
      const plan = i === 0 ? { plan: PLAN } : {};
      okValue(call("tutorTurn", { turn: i + 1, ...plan, question: mcq(p.id) }));
      okValue(call("answer", { kind: "text", text: "B" }, "renderer"));
    });
    const steps = ["put 3 at the end", "swap it with 9", "now it is a heap"].map((text) => ({
      text,
    }));
    const ask = (turn: number, grade = {}) =>
      okValue(call("tutorTurn", { turn, ...grade, question: { ...free("halving", 2), steps } }));
    const open = (turn: number, step: number, caller: "agent" | "renderer" = "renderer") =>
      call("showStep", { turn, step }, caller);
    const answer = () => okValue(call("answer", { kind: "text", text: "x" }, "renderer"));
    const last = () => state().exchanges.at(-1);
    ask(5);
    expect(last()).toMatchObject({ turn: 5, stepsAllowed: 2 });
    expect(last()?.stepsSeen).toBeUndefined();

    const woken = digests.length;
    okValue(open(5, 1));
    okValue(open(5, 1));
    expect(last()).toMatchObject({ stepsSeen: 1, stepsAllowed: 2 });
    expect(ops.at(-1)).toMatchObject({ type: "track", changes: [] });
    expect(digests.length).toBe(woken);
    okValue(open(5, 2));
    expect(refusal(open(5, 3))).toBe("step 3 is for the learner to do (2 can open)");
    expect(refusal(open(4, 1))).toBe("question 4 is not the open question");
    expect(refusal(open(5, 1, "agent"))).toContain("may not call showStep");

    // A new sitting on the same course has the same count.
    call("openSession", { id: "sess:2", track: "track:bs" }, "renderer");
    expect(last()).toMatchObject({ stepsSeen: 2 });

    answer();
    expect(refusal(open(5, 1))).toBe("question 5 is not the open question");
    ask(6, { grade: { verdict: "correct" } });
    expect(state().exchanges.at(-2)).toMatchObject({ verdict: "correct", stepsSeen: 2 });
    expect(last()).toMatchObject({ turn: 6, stepsAllowed: 1 });
    answer();
    okValue(
      call("tutorTurn", { turn: 7, grade: { verdict: "correct" }, question: free("bounds") }),
    );
    expect(state().concepts[0]).toMatchObject({ id: "halving", level: 2 });
    // Only the answer with no opened step is a card, next to the missed placement questions.
    const due = okValue(call("dueCards", {}, "renderer", 60 * DAY)) as DueCard[];
    expect(due.map((c) => c.card).sort()).toEqual([1, 2, 3, 4, 6]);
  });

  test("a re-test of a question in steps opens none of them", () => {
    const { call, state } = setup();
    PLAN.forEach((p, i) => {
      const plan = i === 0 ? { plan: PLAN } : {};
      okValue(call("tutorTurn", { turn: i + 1, ...plan, question: mcq(p.id) }));
      okValue(call("answer", { kind: "text", text: "A" }, "renderer"));
    });
    const steps = [{ text: "first" }, { text: "then" }];
    okValue(call("tutorTurn", { turn: 5, question: { ...free("halving"), steps } }));
    okValue(call("answer", { kind: "text", text: "x" }, "renderer"));
    const grade = { grade: { verdict: "wrong" } };
    for (let turn = 6; state().exchanges.at(-1)?.retestOf !== 5; turn = state().turns + 1) {
      if (turn > 20) throw new Error("the missed card did not come back");
      if (state().owed) {
        const own = turn === 6 ? grade : {};
        okValue(call("tutorTurn", { turn, ...own, question: mcq("bounds") }));
      }
      okValue(call("answer", { kind: "text", text: "A" }, "renderer"));
    }
    const retest = state().exchanges.at(-1);
    expect(retest).toMatchObject({ question: { steps }, stepsAllowed: 0 });
    expect(refusal(call("showStep", { turn: retest?.turn, step: 1 }, "renderer"))).toContain(
      "0 can open",
    );
  });

  test("an ask sitting never records replies: every message just wakes the tutor", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = (method: string, params: unknown, caller: "agent" | "renderer" = "renderer") =>
      d.handle(req(method, params, 5, `c-${method}`, "ask:1", caller));
    call("learnTrack", { track: "track:q", topic: "Q", session: "ask:1", posture: "answer" });
    const s = TrackState.parse(okValue(call("trackState", {})));
    expect(s.posture).toBe("answer");
    expect(okValue(call("answer", { kind: "text", text: "what is a monad?" }))).toEqual({
      recorded: false,
    });
  });
});

function mcq(concept: string, targetLevel = 1) {
  return {
    ...free(concept, targetLevel),
    kind: "mcq" as const,
    options: ["a", "b", "c"],
    answerIndex: 0,
  };
}

const DAY = 86_400_000;

describe("memory: cards, re-tests, review and the final test (spec 12 §6.5)", () => {
  // A placement of right multiple-choice answers at level 2, one per concept: each concept is 2?.
  function placed(targetLevel?: number) {
    const s = setup(targetLevel);
    PLAN.forEach((p, i) => {
      const plan = i === 0 ? { plan: PLAN } : {};
      okValue(s.call("tutorTurn", { turn: i + 1, ...plan, question: mcq(p.id, 2) }));
      okValue(s.call("answer", { kind: "text", text: "A" }, "renderer"));
    });
    return s;
  }

  test("an unprompted check becomes a card; a review answer reschedules it, a review miss lowers the level", () => {
    const { call, state } = placed();
    okValue(call("tutorTurn", { turn: 5, question: mcq("halving", 2) }));
    okValue(call("answer", { kind: "text", text: "A" }, "renderer"));
    expect(state().concepts[0]).toEqual({ id: "halving", label: "rule out half", level: 2 });
    // A right answer schedules its card days ahead: nothing is due on the day of the lesson.
    expect(okValue(call("dueCards", {}, "renderer"))).toEqual([]);
    const later = 30 * DAY;
    const due = okValue(call("dueCards", {}, "renderer", later)) as DueCard[];
    expect(due.map((c) => [c.card, c.question.concept])).toEqual([
      [1, "halving"],
      [2, "invariant"],
      [3, "bounds"],
      [4, "complexity"],
      [5, "halving"],
    ]);
    expect(due[0]).toMatchObject({
      track: "track:bs",
      topic: "Binary search",
      label: "rule out half",
    });
    expect(
      refusal(
        call(
          "reviewCard",
          { track: "track:bs", card: 1, reply: { kind: "text", text: "maybe" } },
          "renderer",
        ),
      ),
    ).toContain("pick one of the options");
    const missed = okValue(
      call(
        "reviewCard",
        { track: "track:bs", card: 1, reply: { kind: "text", text: "B" } },
        "renderer",
      ),
    ) as { verdict: string; changes: unknown[]; dueMs: number };
    expect(missed.verdict).toBe("wrong");
    expect(missed.changes).toEqual([
      { concept: "halving", label: "rule out half", from: "2", to: "1" },
    ]);
    // Missed: the card is due again within the hour.
    expect(missed.dueMs - later).toBeLessThan(DAY / 24);
    // The review row is not a lesson question: the tutor still owes the next turn, number 7.
    const s = state();
    expect(s).toMatchObject({ owed: true, turns: 6 });
    expect(s.exchanges.at(-1)).toMatchObject({ phase: "review", retestOf: 1, verdict: "wrong" });
    expect(
      refusal(
        call(
          "reviewCard",
          { track: "track:bs", card: 6, reply: { kind: "text", text: "A" } },
          "renderer",
        ),
      ),
    ).toContain("not a card");
  });

  test("a partly right answer brings its card back in minutes, in the lesson and in a review", () => {
    const { call } = placed();
    const review = (card: number, self: string, at?: number) =>
      okValue(
        call(
          "reviewCard",
          { track: "track:bs", card, reply: { kind: "text", text: "x" }, self },
          "renderer",
          at,
        ),
      ) as { verdict: string; dueMs: number };
    okValue(call("tutorTurn", { turn: 5, question: free("halving", 2) }));
    okValue(call("answer", { kind: "text", text: "half of it" }, "renderer"));
    okValue(
      call("tutorTurn", { turn: 6, grade: { verdict: "partial" }, question: free("bounds") }),
    );
    const due = okValue(call("dueCards", {}, "renderer", DAY / 24)) as DueCard[];
    expect(due.map((c) => c.card)).toEqual([5]);
    // Two right reviews move the card weeks ahead; a partly right one brings it back at once.
    let now = 30 * DAY;
    for (let i = 0; i < 2; i++) now = review(5, "correct", now).dueMs;
    const partly = review(5, "partial", now);
    expect(partly.verdict).toBe("partial");
    expect(partly.dueMs - now).toBeLessThan(DAY / 24);
  });

  test("the app re-tests a card of another concept after five teach questions, with no tutor turn", () => {
    const { call, state, ops } = placed();
    for (let n = 5; n <= 9; n++) {
      okValue(call("tutorTurn", { turn: n, question: mcq("halving", 2) }));
      const res = okValue(call("answer", { kind: "text", text: "A" }, "renderer")) as {
        retest?: number;
      };
      expect(res.retest).toBe(n === 9 ? 10 : undefined);
    }
    // The card whose concept was checked longest ago: invariant, asked at turn 2.
    const s = state();
    expect(s.owed).toBe(false);
    expect(s.exchanges.at(-1)).toMatchObject({ turn: 10, phase: "teach", retestOf: 2 });
    expect(ops.at(-1)).toMatchObject({ type: "track", state: { turns: 10 } });
    // "Just tell me" on a test question is a wrong answer: the re-test misses, the placement level goes.
    expect(okValue(call("answer", { kind: "tellMe" }, "renderer"))).toMatchObject({
      recorded: true,
      verdict: "wrong",
      changes: [{ concept: "invariant", from: "2?", to: "0" }],
    });
    // "Just tell me" lets the tutor explain it now; the other concepts were placed at 2.
    expect(state()).toMatchObject({
      owed: true,
      explainAllowed: ["invariant"],
    });
  });

  test("the final test starts when every concept is at the target; passing it ends the course", () => {
    const { call, state } = placed(2);
    let n = 5;
    for (const p of PLAN) {
      okValue(call("tutorTurn", { turn: n++, question: mcq(p.id, 2) }));
      okValue(call("answer", { kind: "text", text: "A" }, "renderer"));
    }
    expect(state()).toMatchObject({ phase: "final", final: { asked: 0, length: 5 } });
    for (const p of PLAN) {
      okValue(call("tutorTurn", { turn: n++, question: mcq(p.id, 2) }));
      okValue(call("answer", { kind: "text", text: "A" }, "renderer"));
    }
    expect(state().final).toEqual({ asked: 4, length: 5, left: [] });
    expect(refusal(call("tutorTurn", { turn: n, question: mcq("bounds", 2) }))).toContain(
      "connect",
    );
    okValue(call("tutorTurn", { turn: n++, question: { ...free("bounds", 2), form: "connect" } }));
    okValue(
      call("answer", { kind: "text", text: "the bounds keep the halves honest" }, "renderer"),
    );
    expect(state().endsIfCorrect).toBe(true);
    okValue(call("tutorTurn", { turn: n, grade: { verdict: "correct" } }));
    expect(state()).toMatchObject({ phase: "done", owed: false, weakest: [] });
    expect(refusal(call("tutorTurn", { turn: n, question: free("bounds") }))).toContain("complete");
  });

  test("an app-graded last question of the final test ends the course in the answer, with no tutor turn", () => {
    const { call, state } = placed(2);
    let n = 5;
    for (const p of [...PLAN, ...PLAN]) {
      okValue(call("tutorTurn", { turn: n++, question: mcq(p.id, 2) }));
      okValue(call("answer", { kind: "text", text: "A" }, "renderer"));
    }
    expect(state().final).toEqual({ asked: 4, length: 5, left: [] });
    okValue(
      call("tutorTurn", {
        turn: n++,
        question: code("bounds", { targetLevel: 2, form: "connect" }),
      }),
    );
    expect(okValue(call("answer", { kind: "code", code: RIGHT }, "renderer"))).toMatchObject({
      verdict: "correct",
      state: { phase: "done", owed: false },
    });
    expect(refusal(call("tutorTurn", { turn: n, grade: { verdict: "correct" } }))).toContain(
      "complete",
    );
  });

  test("home and the model screen read the same levels as the lesson", () => {
    const { call, state } = placed();
    okValue(call("tutorTurn", { turn: 5, question: mcq("halving", 2) }));
    okValue(call("answer", { kind: "text", text: "A" }, "renderer"));
    okValue(call("tutorTurn", { turn: 6, question: mcq("invariant", 2) }));
    okValue(call("answer", { kind: "text", text: "B" }, "renderer"));
    const later = 30 * DAY;
    const map = SkillMap.parse(okValue(call("skillMap", { track: "track:bs" }, "renderer", later)));
    const lesson = state().concepts;
    expect(map.concepts.map(({ id, level, provisional }) => ({ id, level, provisional }))).toEqual(
      lesson.map(({ id, level, provisional }) => ({ id, level, provisional })),
    );
    // halving 2 of 4, the others 0: the placed 2? of bounds and complexity counts once confirmed.
    expect(map.overall).toBe(2 / 16);
    // Every unprompted check is a card, a miss too: invariant holds its placement card and the miss.
    expect(map.concepts.map((c) => c.due)).toEqual([2, 2, 1, 1]);
    expect(map.concepts[1]?.misconceptions).toEqual([]);
    expect(okValue(call("tracks", {}, "renderer", later))).toEqual([
      { id: "track:bs", topic: "Binary search", overall: 2 / 16, complete: false, due: 6 },
    ]);
  });
});

// A code question: write sum(xs). Its model answer passes both tests; its starter passes none.
function code(concept: string, extra: Record<string, unknown> = {}) {
  return {
    concept,
    targetLevel: 2,
    form: "apply" as const,
    kind: "code" as const,
    text: "Write sum(xs): the sum of the numbers in xs.",
    code: {
      language: "js" as const,
      starter: "function sum(xs) {\n  // your code\n}",
      tests: ["sum([1, 2, 3]) === 6", "sum([]) === 0"],
    },
    modelAnswer: "function sum(xs) { return xs.reduce((a, b) => a + b, 0); }",
    ...extra,
  };
}

const RIGHT = "function sum(xs) { return xs.reduce((a, b) => a + b, 0); }";
// Fails on the empty list: reduce with no start value throws.
const HALF = "function sum(xs) { return xs.reduce((a, b) => a + b); }";

describe("code questions and code cards: the app runs the tests, no model", () => {
  test("a code question is checked when the tutor asks it: the model answer must pass, the starter fail", () => {
    const { call } = setup();
    const wrongAnswer = code("halving", { modelAnswer: HALF });
    expect(refusal(call("tutorTurn", { turn: 1, plan: PLAN, question: wrongAnswer }))).toContain(
      "it fails: sum([]) === 0",
    );
    const solved = code("halving", { code: { ...code("halving").code, starter: RIGHT } });
    expect(refusal(call("tutorTurn", { turn: 1, plan: PLAN, question: solved }))).toContain(
      "already passes",
    );
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: code("halving") }));
  });

  test("the learner's code is graded by its tests; a typed message is not run as code", () => {
    const { call, state } = setup();
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: code("halving") }));
    // A message on a placement code question goes to the tutor ungraded.
    const asked = { kind: "text" as const, text: "what is xs?", draft: HALF };
    const message = okValue(call("answer", asked, "renderer"));
    expect(message).toMatchObject({ recorded: true });
    expect(message).not.toHaveProperty("verdict");
    expect(state().owed).toBe(true);
    // The unfinished code is recorded with the message, and the app does not run it.
    expect(state().exchanges.at(-1)?.reply).toEqual(asked);
    okValue(call("tutorTurn", { turn: 2, question: code("halving") }));
    const graded = okValue(call("answer", { kind: "code", code: HALF }, "renderer"));
    expect(graded).toMatchObject({ recorded: true, verdict: "partial" });
    const last = state().exchanges.at(-1);
    expect(last?.reply).toEqual({
      kind: "code",
      code: HALF,
      run: { passed: [true, false] },
    });
    // The tutor may not grade code.
    expect(
      refusal(
        call("tutorTurn", { turn: 3, grade: { verdict: "correct" }, question: free("bounds") }),
      ),
    ).toContain("the app already graded the last reply (partial)");
    // Code for a question that is not a code question is refused.
    okValue(call("tutorTurn", { turn: 3, question: free("bounds") }));
    expect(refusal(call("answer", { kind: "code", code: RIGHT }, "renderer"))).toContain(
      "not a code question",
    );
  });

  test("a code card comes back in review: it takes code, runs the tests, and a miss lowers the level", () => {
    const { call, state } = setup();
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: mcq("halving", 2) }));
    okValue(call("answer", { kind: "text", text: "A" }, "renderer"));
    for (const [n, p] of PLAN.slice(1).entries()) {
      okValue(call("tutorTurn", { turn: n + 2, question: mcq(p.id, 2) }));
      okValue(call("answer", { kind: "text", text: "A" }, "renderer"));
    }
    okValue(call("tutorTurn", { turn: 5, question: code("halving") }));
    expect(okValue(call("answer", { kind: "code", code: RIGHT }, "renderer"))).toMatchObject({
      verdict: "correct",
    });
    expect(state().concepts[0]).toMatchObject({ id: "halving", level: 2 });
    const later = 30 * DAY;
    const due = okValue(call("dueCards", {}, "renderer", later)) as DueCard[];
    const card = due.find((c) => c.question.kind === "code");
    expect(card).toMatchObject({
      card: 5,
      question: { code: { tests: ["sum([1, 2, 3]) === 6", "sum([]) === 0"] } },
    });
    const answer = (reply: unknown) =>
      call("reviewCard", { track: "track:bs", card: 5, reply }, "renderer", later);
    expect(refusal(answer({ kind: "text", text: "A" }))).toContain("answered with code");
    const missed = okValue(answer({ kind: "code", code: "function sum(xs) { return 1; }" }));
    expect(missed).toMatchObject({
      verdict: "wrong",
      run: { passed: [false, false] },
      changes: [{ concept: "halving", from: "2", to: "1" }],
    });
    // A right review answer reschedules the card but never raises the level.
    expect(okValue(answer({ kind: "code", code: RIGHT }))).toMatchObject({
      verdict: "correct",
      changes: [],
    });
  });
});

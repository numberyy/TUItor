import { describe, expect, test } from "bun:test";
import {
  type DispatchResponse,
  type DueCard,
  type LiveOp,
  type SkillMap,
  TrackState,
} from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { req } from "./helpers";

// The Socratic turn loop through Dispatch (spec 12 §6), with no model: the agent's moves are written
// out by hand. Covers what the journeys do not reach: an answer names the open question, the kept
// code, the opened steps, reviews beside an open question, a partly right card, and a course that
// ends on an app-graded answer.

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
    rubric: ["states the mechanism", "explains why it holds"],
    modelAnswer: "a",
  };
}

function graded(verdict: "correct" | "partial" | "wrong", quote: string) {
  return {
    verdict,
    evidence: {
      matched: verdict === "correct" ? ["states the mechanism"] : [],
      missing: verdict === "correct" ? [] : ["explains why it holds"],
      quote,
    },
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
  // The learner's reply to the question on the screen.
  const answer = (reply: object) =>
    call("answer", { ...reply, turn: state().exchanges.at(-1)?.turn }, "renderer");
  return { d, call, state, answer, digests, ops };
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
  test("an answer names the open question: one for another question, or for none, is refused", () => {
    const { call, state, digests } = setup();
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: mcq("halving") }));
    const pick = (turn?: number) => call("answer", { kind: "text", text: "A", turn }, "renderer");
    okValue(pick(1));
    // The tutor owes a turn: typed text queues as a pending steering note and wakes the tutor.
    for (const turn of [undefined, 1, 7]) {
      expect(okValue(pick(turn))).toEqual({ recorded: false, queued: true });
    }
    okValue(call("tutorTurn", { turn: 2, question: mcq("invariant") }));
    const woken = digests.length;
    for (const turn of [undefined, 1, 3]) {
      expect(refusal(pick(turn))).toBe("the open question is not the one on your screen");
    }
    expect(state().exchanges.at(-1)?.reply).toBeUndefined();
    expect(digests.length).toBe(woken);
    okValue(pick(2));
    expect(state().exchanges.at(-1)?.reply).toEqual({ kind: "text", text: "A" });
  });

  test("a draft stays with the open code question until its reply; it is no answer and wakes nobody", () => {
    const { call, answer, state, digests, ops } = setup();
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
    okValue(answer({ kind: "code", code: "let x = 1;" }));
    expect(state().exchanges[0]).toMatchObject({ verdict: "correct" });
    expect(state().exchanges[0]?.draft).toBeUndefined();
    expect(refusal(save({ turn: 1, code: "x" }))).toBe("question 1 is not the open question");
    okValue(call("tutorTurn", { turn: 2, question: free("invariant") }));
    expect(refusal(save({ turn: 2, code: "x" }))).toBe("question 2 is not a code question");
  });

  test("the learner opens steps of a solution: the daemon counts them, and the answer is prompted", () => {
    const { call, answer, state, digests, ops } = setup();
    PLAN.forEach((p, i) => {
      const plan = i === 0 ? { plan: PLAN } : {};
      okValue(call("tutorTurn", { turn: i + 1, ...plan, question: mcq(p.id) }));
      okValue(answer({ kind: "text", text: "B" }));
    });
    const steps = ["put 3 at the end", "swap it with 9", "now it is a heap"].map((text) => ({
      text,
    }));
    const ask = (turn: number, grade = {}) =>
      okValue(call("tutorTurn", { turn, ...grade, question: { ...free("halving", 2), steps } }));
    const open = (turn: number, step: number, caller: "agent" | "renderer" = "renderer") =>
      call("showStep", { turn, step }, caller);
    const say = () => okValue(answer({ kind: "text", text: "x" }));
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

    say();
    expect(refusal(open(5, 1))).toBe("question 5 is not the open question");
    // Turn 5 is the 5th teach check so grading it triggers an automatic re-test card at turn 6.
    okValue(call("tutorTurn", { turn: 6, grade: graded("correct", "x") }));
    expect(state().exchanges.at(-1)?.retestOf).toBeDefined();
    okValue(answer({ kind: "text", text: "A" }));
    ask(7);
    expect(state().exchanges.at(-3)).toMatchObject({ verdict: "correct", stepsSeen: 2 });
    expect(last()).toMatchObject({ turn: 7, stepsAllowed: 1 });
    say();
    okValue(
      call("tutorTurn", {
        turn: 8,
        grade: graded("correct", "x"),
        question: free("bounds"),
      }),
    );
    expect(state().concepts[0]).toMatchObject({ id: "halving", level: 2 });
    // Only the answer with no opened step is a card, next to the missed opening checks.
    const due = okValue(call("dueCards", {}, "renderer", 60 * DAY)) as DueCard[];
    expect(due.map((c) => c.card).sort()).toEqual([1, 2, 3, 4, 7]);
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

// The cards that a review at this time asks.
function cardsDue(call: ReturnType<typeof setup>["call"], at: number): number[] {
  return (okValue(call("dueCards", {}, "renderer", at)) as DueCard[]).map((c) => c.card);
}

describe("memory: cards, review and the final test (spec 12 §6.5)", () => {
  // A placement of right multiple-choice answers at level 2, one per concept: each concept is 2?.
  function placed(targetLevel?: number) {
    const s = setup(targetLevel);
    PLAN.forEach((p, i) => {
      const plan = i === 0 ? { plan: PLAN } : {};
      okValue(s.call("tutorTurn", { turn: i + 1, ...plan, question: mcq(p.id, 2) }));
      okValue(s.answer({ kind: "text", text: "A" }));
    });
    return s;
  }

  test("many reviews do not push the open question out of the state", () => {
    const { call, state } = placed();
    okValue(call("tutorTurn", { turn: 5, question: free("halving", 2) }));
    for (let i = 0; i < 40; i++) {
      const reply = { kind: "text", text: "A" };
      okValue(call("reviewCard", { track: "track:bs", card: 1, reply }, "renderer", 30 * DAY));
    }
    expect(state()).toMatchObject({ owed: false, turns: 45 });
    expect(state().exchanges.at(-1)?.turn).toBe(5);
  });

  test("a partly right answer brings its card back in minutes, in the lesson and in a review", () => {
    const { call, answer } = setup();
    const review = (self: string, at: number) => {
      const reply = { kind: "text", text: "x" };
      return okValue(
        call("reviewCard", { track: "track:bs", card: 1, reply, self }, "renderer", at),
      );
    };
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving", 2) }));
    okValue(answer({ kind: "text", text: "half of it" }));
    okValue(
      call("tutorTurn", {
        turn: 2,
        grade: graded("partial", "half of it"),
        question: free("bounds"),
      }),
    );
    expect(cardsDue(call, DAY / 24)).toEqual([1]);
    // Two right reviews move the card weeks ahead; a partly right one brings it back at once.
    review("correct", 30 * DAY);
    review("correct", 60 * DAY);
    expect(cardsDue(call, 67 * DAY)).not.toContain(1);
    const now = 200 * DAY;
    expect(review("partial", now)).toMatchObject({ verdict: "partial" });
    expect(cardsDue(call, now)).not.toContain(1);
    expect(cardsDue(call, now + DAY / 24)).toContain(1);
  });

  test("the review, the due count and the AI program's list leave out the easy cards of a concept", () => {
    const { call, answer, state } = placed();
    for (const level of [3, 3, 4]) {
      while (!state().owed) okValue(answer({ kind: "text", text: "A" }));
      okValue(call("tutorTurn", { turn: state().turns + 1, question: mcq("halving", level) }));
      okValue(answer({ kind: "text", text: "A" }));
    }
    const at = 60 * DAY;
    const due = cardsDue(call, at);
    const map = okValue(call("skillMap", { track: "track:bs" }, "renderer", at)) as SkillMap;
    expect(map.concepts.map((c) => c.due)).toEqual([2, 1, 1, 1]);
    expect(due).toHaveLength(5);
  });

  test("a free-question course triggers an in-lesson re-test card right after grading the 5th teach turn", () => {
    const { call, answer, state } = setup();
    for (let i = 0; i < 5; i++) {
      const concept = i === 0 ? "bounds" : "halving";
      okValue(
        call("tutorTurn", {
          turn: i + 1,
          ...(i === 0 ? { plan: PLAN } : {}),
          ...(i > 0 ? { grade: graded("correct", "answer") } : {}),
          question: free(concept, i === 0 ? 3 : 2, `teach ${i + 1}`),
        }),
      );
      okValue(answer({ kind: "text", text: "answer" }));
    }
    expect(state().retestAfterGrade).toBe(true);
    okValue(call("tutorTurn", { turn: 6, grade: graded("correct", "answer") }));
    const open = state().exchanges.at(-1);
    expect(open?.retestOf).toBe(1);
    expect(open?.question?.concept).toBe("bounds");
    expect(state().owed).toBe(false);
  });

  test("an app-graded capstone synthesis check ends the course in the answer, with no extra tutor turn", () => {
    const { call, answer, state } = placed(2);
    for (const p of PLAN) {
      while (!state().owed) okValue(answer({ kind: "text", text: "A" }));
      okValue(call("tutorTurn", { turn: state().turns + 1, question: mcq(p.id, 2) }));
      okValue(answer({ kind: "text", text: "A" }));
    }
    while (!state().owed) okValue(answer({ kind: "text", text: "A" }));
    expect(state().phase).toBe("capstone");
    const capTurn = state().turns + 1;
    okValue(
      call("tutorTurn", {
        turn: capTurn,
        question: code("bounds", { targetLevel: 2, form: "connect" }),
      }),
    );
    expect(okValue(answer({ kind: "code", code: RIGHT }))).toMatchObject({
      verdict: "correct",
    });
    expect(state()).toMatchObject({ phase: "done", owed: false });
    expect(
      refusal(call("tutorTurn", { turn: capTurn + 1, grade: { verdict: "correct" } })),
    ).toContain("complete");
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

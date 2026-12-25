import { type DispatchContext, type DispatchRequest, PROTOCOL_VERSION } from "@tuitor/schemas";
import type { Dispatch } from "../src/index";

// Shared builders for the Dispatch + Journal + replay tests. The recorded-session fixture under
// test/fixtures/ is produced by `recordLessonSession` here (regenerate with scripts/gen-fixture.ts),
// never hand-edited.

// A request builder with a fixed injected clock and calling session: no ambient time, ever.
// Each call carries its own callId so journal partitioning and verification have stable keys.
export function req(
  method: string,
  params: unknown,
  nowMs: number,
  callId: string,
  session?: string,
  caller: DispatchRequest["caller"] = "agent",
): DispatchRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller,
    method,
    params,
    context: { nowMs, session } satisfies DispatchContext,
  };
}

export const PLAN = [
  { id: "halving", label: "rule out half" },
  { id: "invariant", label: "target stays in range" },
  { id: "bounds", label: "lo and hi updates" },
  { id: "sum", label: "sum a list" },
];

export function freeQuestion(concept: string, targetLevel = 1) {
  return {
    concept,
    targetLevel,
    form: "recall" as const,
    kind: "free" as const,
    text: `q on ${concept}`,
    rubric: ["states the core rule", "explains why it works"],
    modelAnswer: "a",
  };
}

// A code question: write sum(xs). Its model answer passes both tests; its starter passes none.
export function codeQuestion(concept: string) {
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
  };
}

// Fails on the empty list: reduce with no start value throws.
const HALF_SUM = "function sum(xs) { return xs.reduce((a, b) => a + b); }";

// Drive one small lesson entirely through Dispatch, in call order, advancing the injected clock
// deterministically: open, then a placement of four questions (a free answer, a multiple-choice answer
// the daemon grades, a "just tell me", a code answer graded by its tests), a code run, the cost meter,
// the skill map, close. Every record read is one this session itself wrote, so verification replay
// over a fresh empty DB is byte-stable.
export function recordLessonSession(d: Dispatch, session = "lesson-fix"): void {
  let t = 1_000;
  let n = 0;
  const call = (method: string, params: unknown, caller: DispatchRequest["caller"] = "agent") => {
    t += 10;
    n += 1;
    return d.handle(req(method, params, t, `${session}-${n}`, session, caller));
  };
  call(
    "learnTrack",
    { track: "track:bs", topic: "Binary search", session, posture: "teach" },
    "renderer",
  );
  call("trackState", {});
  call("tutorTurn", { turn: 1, plan: PLAN, question: freeQuestion("halving", 2) });
  call("answer", { kind: "text", text: "the left half", turn: 1 }, "renderer");
  call("tutorTurn", {
    turn: 2,
    grade: {
      verdict: "correct",
      evidence: {
        matched: ["states the core rule"],
        missing: [],
        quote: "the left half",
      },
    },
    question: {
      ...freeQuestion("invariant"),
      kind: "mcq",
      options: ["a", "b", "c"],
      answerIndex: 0,
    },
  });
  call("answer", { kind: "text", text: "A", turn: 2 }, "renderer");
  call("tutorTurn", { turn: 3, question: freeQuestion("bounds") });
  call("answer", { kind: "tellMe", turn: 3 }, "renderer");
  call("tutorTurn", { turn: 4, question: codeQuestion("sum") });
  call("runCode", { source: "1 + 1", language: "js" }, "renderer");
  call("answer", { kind: "code", code: HALF_SUM, turn: 4 }, "renderer");
  call("reportUsage", { inputTokens: 100, outputTokens: 20, costUsd: 0.01 });
  call("skillMap", { track: "track:bs" }, "renderer");
  call("closeSession", { session }, "renderer");
}

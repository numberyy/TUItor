import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Context, ToolCall } from "@earendil-works/pi-ai";
import { Dispatch, openDb } from "@tuitor/daemon";
import {
  DIGEST_VERSION,
  type Digest,
  type DispatchResponse,
  type LiveOp,
  PROTOCOL_VERSION,
  TrackState,
} from "@tuitor/schemas";
import {
  ASK_SYSTEM_PROMPT,
  type EmitTurnMove,
  SignInRejected,
  TUTOR_SYSTEM_PROMPT,
  TUTOR_TOOL_NAME,
  TutorAgent,
  usageOf,
} from "../src/index";

// The model adapter of the Socratic loop against a real in-process Dispatch, with the model replaced
// by a function: the turn the model makes, the rules the daemon applies, the retry, the loud failure,
// and the ask chat. Zero tokens.

const S = "sess:t";
const PLAN = [
  { id: "halving", label: "rule out half" },
  { id: "invariant", label: "target stays in range" },
  { id: "bounds", label: "lo and hi updates" },
  { id: "complexity", label: "why log n" },
];
const QUESTION = {
  concept: "halving",
  targetLevel: 1,
  form: "recall",
  kind: "free",
  text: "What does one comparison rule out?",
  modelAnswer: "half the range",
};

function message(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}) {
  return {
    role: "assistant",
    content,
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "test",
    usage: {
      input: 1200,
      output: 80,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1280,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 0,
    ...extra,
  } as AssistantMessage;
}

let calls = 0;
const toolCall = (args: object, name = TUTOR_TOOL_NAME): ToolCall => ({
  type: "toolCall",
  id: `c${calls++}`,
  name,
  arguments: args as ToolCall["arguments"],
});

const digest = (text: string): Digest => ({ version: DIGEST_VERSION, session: S, text });

function setup(posture: "teach" | "answer", replies: (AssistantMessage | Error)[]) {
  const d = new Dispatch(openDb(":memory:"));
  let n = 0;
  const send = (method: string, params: unknown, caller: "agent" | "renderer"): DispatchResponse =>
    d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: `c${n++}`,
      caller,
      method,
      params,
      context: { nowMs: 1000 + n, session: S },
    });
  send(
    "learnTrack",
    { track: "track:bs", topic: "Binary search", session: S, posture },
    "renderer",
  );
  const ops: LiveOp[] = [];
  d.subscribeLive(S, (op) => ops.push(op));
  const methods: string[] = [];
  const emit: EmitTurnMove = async (move) => {
    methods.push(move.call.method);
    return send(move.call.method, { ...move.call.params, session: S }, "agent");
  };
  const contexts: Context[] = [];
  const queue = [...replies];
  const agent = new TutorAgent({
    model: async (context) => {
      contexts.push(structuredClone(context));
      const next = queue.shift();
      if (!next) throw new Error("the test model has no reply left");
      if (next instanceof Error) throw next;
      return next;
    },
    now: () => 5000,
  });
  const state = () => {
    const res = send("trackState", {}, "renderer");
    if (res.result.outcome !== "ok") throw new Error(JSON.stringify(res.result));
    return TrackState.parse(res.result.value);
  };
  const answer = (text: string) => send("answer", { kind: "text", text }, "renderer");
  return { agent, emit, contexts, methods, ops, state, answer };
}

describe("TutorAgent — one model call per owed turn", () => {
  test("at start on a fresh Track it sends the plan and the first question", async () => {
    const t = setup("teach", [message([toolCall({ plan: PLAN, question: QUESTION })])]);
    await t.agent.start(t.emit);
    expect(t.state()).toMatchObject({ phase: "placement", turns: 1, owed: false });
    const [context] = t.contexts;
    expect(context?.systemPrompt).toBe(TUTOR_SYSTEM_PROMPT);
    expect(context?.tools?.map((tool) => tool.name)).toEqual([TUTOR_TOOL_NAME]);
    expect(JSON.stringify(context?.messages)).toContain("Concepts: none yet");
    expect(t.methods).toEqual(["trackState", "reportUsage", "tutorTurn"]);
  });

  test("no turn owed: no model call", async () => {
    const t = setup("teach", [message([toolCall({ plan: PLAN, question: QUESTION })])]);
    await t.agent.start(t.emit);
    await t.agent.start(t.emit);
    await t.agent.turn(digest("hello"), t.emit);
    expect(t.contexts).toHaveLength(1);
  });

  test("a refused turn is tried once more, with the daemon's reason in the prompt", async () => {
    const t = setup("teach", [
      message([toolCall({ question: QUESTION })]),
      message([toolCall({ plan: PLAN, question: QUESTION })]),
    ]);
    await t.agent.start(t.emit);
    expect(t.state().turns).toBe(1);
    expect(JSON.stringify(t.contexts[1]?.messages)).toContain("the first turn must send the plan");
  });

  test("two unusable replies: the learner is told, and their next message tries again", async () => {
    const t = setup("teach", [
      message([{ type: "text", text: "Let me think." }]),
      message([toolCall({ plan: PLAN, question: QUESTION }), toolCall({ question: QUESTION })]),
      message([toolCall({ plan: PLAN, question: QUESTION })]),
    ]);
    await t.agent.start(t.emit);
    expect(t.state().turns).toBe(0);
    expect(JSON.stringify(t.contexts[1]?.messages)).toContain("got none");
    const told = t.ops.filter((op) => op.type === "text");
    expect(told.at(-1)).toMatchObject({ type: "text" });
    expect(JSON.stringify(told.at(-1))).toContain(`expected one ${TUTOR_TOOL_NAME} call`);
    t.answer("hello?");
    await t.agent.turn(digest("hello?"), t.emit);
    expect(t.state().turns).toBe(1);
  });

  test("a model error is a problem like any other, not a crash", async () => {
    const t = setup("teach", [
      message([], { stopReason: "error", errorMessage: "HTTP 500" }),
      message([toolCall({ plan: PLAN, question: QUESTION })]),
    ]);
    await t.agent.start(t.emit);
    expect(t.state().turns).toBe(1);
    expect(JSON.stringify(t.contexts[1]?.messages)).toContain("HTTP 500");
  });

  test("a rejected sign-in: one model call, the learner is told to log in, and a message continues", async () => {
    const t = setup("teach", [
      new SignInRejected("Your token has expired."),
      message([toolCall({ plan: PLAN, question: QUESTION })]),
    ]);
    await t.agent.start(t.emit);
    expect(t.contexts).toHaveLength(1);
    expect(t.ops.filter((op) => op.type === "text")).toEqual([
      {
        type: "text",
        text: "The tutor could not make its next question (Your token has expired.). Run `tuitor login` in another terminal first. Send any message to try again.",
      },
    ]);
    t.answer("done");
    await t.agent.turn(digest("done"), t.emit);
    expect(t.state().turns).toBe(1);
  });

  test("the learner's reply reaches the next prompt, and the model's grade is recorded", async () => {
    const t = setup("teach", [
      message([toolCall({ plan: PLAN, question: QUESTION })]),
      message([
        toolCall({
          grade: { verdict: "correct" },
          question: { ...QUESTION, concept: "invariant", text: "Where must the target be?" },
        }),
      ]),
    ]);
    await t.agent.start(t.emit);
    t.answer("half of the remaining range");
    await t.agent.turn(digest("half of the remaining range"), t.emit);
    expect(JSON.stringify(t.contexts[1]?.messages)).toContain("half of the remaining range");
    expect(t.state().exchanges[0]?.verdict).toBe("correct");
  });
});

describe("TutorAgent — an ask sitting is a plain chat", () => {
  test("each learner message gets an answer through agentText, with the chat so far", async () => {
    const t = setup("answer", [
      message([{ type: "text", text: "A monad is a pattern for chaining steps." }], {
        stopReason: "stop",
      }),
      message([{ type: "text", text: "For example, Promise.then." }], { stopReason: "stop" }),
    ]);
    await t.agent.start(t.emit);
    expect(t.contexts).toHaveLength(0);
    t.answer("what is a monad?");
    await t.agent.turn(digest("what is a monad?"), t.emit);
    t.answer("example?");
    await t.agent.turn(digest("example?"), t.emit);
    expect(t.contexts[1]?.systemPrompt).toBe(ASK_SYSTEM_PROMPT);
    expect(t.contexts[1]?.tools).toBeUndefined();
    expect(t.contexts[1]?.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(t.contexts[1]?.messages[2]?.content).toBe("example?");
    expect(t.ops.filter((op) => op.type === "text").map((op) => JSON.stringify(op))).toEqual([
      JSON.stringify({ type: "text", text: "A monad is a pattern for chaining steps." }),
      JSON.stringify({ type: "text", text: "For example, Promise.then." }),
    ]);
    expect(t.state().turns).toBe(0);
  });

  test("a rejected sign-in says to log in, and the question sent again is in the chat once", async () => {
    const t = setup("answer", [
      new SignInRejected("Your token has expired."),
      message([{ type: "text", text: "A pattern." }], { stopReason: "stop" }),
    ]);
    await t.agent.turn(digest("what is a monad?"), t.emit);
    expect(t.ops.filter((op) => op.type === "text")).toEqual([
      {
        type: "text",
        text: "The tutor could not answer (Your token has expired.). Run `tuitor login` in another terminal first. Send the question again.",
      },
    ]);
    await t.agent.turn(digest("what is a monad?"), t.emit);
    expect(t.contexts[1]?.messages).toHaveLength(1);
  });
});

describe("usageOf — the cost meter's numbers", () => {
  test("tokens and cache numbers pass through; a zero cost is left out, not reported as $0", () => {
    const m = message([]);
    expect(usageOf(m)).toEqual({
      inputTokens: 1200,
      outputTokens: 80,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    const priced = message([], {
      usage: { ...m.usage, cost: { ...m.usage.cost, total: 0.004 } },
    });
    expect(usageOf(priced).costUsd).toBe(0.004);
  });
});

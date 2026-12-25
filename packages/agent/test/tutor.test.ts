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
  type EmitTurnMove,
  TUTOR_SYSTEM_PROMPT,
  TUTOR_TOOL_NAME,
  TutorAgent,
  usageOf,
} from "../src/index";

// The model adapter of the Socratic loop against a real in-process Dispatch, with the model replaced
// by a function: the prompt of the first turn, a reply with no tutor_turn call or with two of them, and
// the usage numbers. Zero tokens.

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
  rubric: ["names half the search range", "explains sorted order enables elimination"],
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

function setup(replies: AssistantMessage[]) {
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
    { track: "track:bs", topic: "Binary search", session: S, posture: "teach" },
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
    const t = setup([message([toolCall({ plan: PLAN, question: QUESTION })])]);
    await t.agent.start(t.emit);
    expect(t.state()).toMatchObject({ phase: "teach", turns: 1, owed: false });
    const [context] = t.contexts;
    expect(context?.systemPrompt).toBe(TUTOR_SYSTEM_PROMPT);
    expect(context?.tools?.map((tool) => tool.name)).toEqual([TUTOR_TOOL_NAME]);
    expect(JSON.stringify(context?.messages)).toContain("Concepts: none yet");
    expect(t.methods).toEqual(["trackState", "reportUsage", "tutorTurn"]);
  });

  test("two unusable replies: the learner is told, and their next message tries again", async () => {
    const t = setup([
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

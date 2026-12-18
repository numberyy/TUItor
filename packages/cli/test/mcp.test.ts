import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Dispatch, openDb } from "@tuitor/daemon";
import { type DispatchResponse, PROTOCOL_VERSION } from "@tuitor/schemas";
import { buildMcpServer, getDueReviews, getLearnerProfile, type McpCaller } from "../src/mcp";

// The learner-model MCP server: two read-only tools over the McpCaller seam, run here against an
// in-process Dispatch as the `mcp` caller — the same front door the stdio server crosses over the
// socket. No daemon process, no tokens.

const DAY = 86_400_000;

// One small course: a plan and a multiple-choice question answered right, which makes a card.
function courseWithACard(): Dispatch {
  const d = new Dispatch(openDb(":memory:"));
  let n = 0;
  const send = (caller: "renderer" | "agent", method: string, params: object) => {
    const res = d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: `setup-${n++}`,
      caller,
      method,
      params,
      context: { nowMs: 1_000 + n, session: "s1" },
    });
    expect(res.result.outcome).toBe("ok");
  };
  send("renderer", "learnTrack", { track: "track:bs", topic: "Binary search", session: "s1" });
  send("agent", "tutorTurn", {
    turn: 1,
    plan: [
      { id: "halving", label: "rule out half" },
      { id: "invariant", label: "target stays in range" },
      { id: "bounds", label: "lo and hi updates" },
      { id: "complexity", label: "why log n" },
    ],
    question: {
      concept: "halving",
      targetLevel: 1,
      form: "recall",
      kind: "mcq",
      text: "What does one comparison rule out?",
      options: ["half the range", "one item", "nothing"],
      answerIndex: 0,
      modelAnswer: "half the range",
    },
  });
  send("renderer", "answer", { kind: "text", text: "A" });
  return d;
}

function mcpCaller(d: Dispatch, nowMs: number): McpCaller {
  let n = 0;
  return async (method, params) =>
    d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: `mcp-${n++}`,
      caller: "mcp",
      method,
      params,
      context: { nowMs },
    });
}

function json(result: { content: { text: string }[]; isError?: boolean }): unknown {
  expect(result.isError).toBeFalsy();
  return JSON.parse(result.content[0]?.text ?? "");
}

describe("get_due_reviews", () => {
  test("lists the cards due now, without their answers", async () => {
    const d = courseWithACard();
    expect(json(await getDueReviews(mcpCaller(d, 2_000)))).toEqual({ count: 0, due: [] });
    const later = await getDueReviews(mcpCaller(d, 60 * DAY));
    expect(json(later)).toEqual({
      count: 1,
      due: [
        {
          course: "Binary search",
          concept: "rule out half",
          kind: "mcq",
          question: "What does one comparison rule out?",
        },
      ],
    });
    expect(later.content[0]?.text).not.toContain("half the range");
  });
});

describe("get_learner_profile", () => {
  test("lists every course with its level per subskill and its due cards", async () => {
    const d = courseWithACard();
    const profile = json(await getLearnerProfile(mcpCaller(d, 60 * DAY))) as {
      courses: {
        course: string;
        targetLevel: number;
        due: number;
        concepts: { concept: string; level: number; provisional?: number; due: number }[];
      }[];
    };
    expect(profile.courses).toHaveLength(1);
    const course = profile.courses[0];
    expect(course?.course).toBe("Binary search");
    expect(course?.targetLevel).toBe(4);
    expect(course?.due).toBe(1);
    expect(course?.concepts.map((c) => c.concept)).toEqual([
      "rule out half",
      "target stays in range",
      "lo and hi updates",
      "why log n",
    ]);
    expect(course?.concepts[0]?.due).toBe(1);
    // The placement answer gave a level that a second check has not confirmed yet.
    expect(course?.concepts[0]?.provisional).toBeGreaterThan(0);
    expect(course?.concepts[1]?.provisional).toBeUndefined();
  });
});

describe("the mcp caller", () => {
  test("may not write: an answer or a tutor turn is refused at the seam", async () => {
    const d = courseWithACard();
    const caller = mcpCaller(d, 2_000);
    for (const [method, params] of [
      ["answer", { kind: "text", text: "B" }],
      ["tutorTurn", { turn: 2 }],
    ] as const) {
      const res = await caller(method, params);
      expect(res.result.outcome).toBe("refusal");
    }
  });

  test("a failed read comes back as an error result with the daemon's reason, never a throw", async () => {
    const refusing: McpCaller = async (): Promise<DispatchResponse> => ({
      protocolVersion: PROTOCOL_VERSION,
      callId: "x",
      elapsedMs: 0,
      result: { outcome: "refusal", refusal: { refused: "tracks", reason: "no", permitted: [] } },
    });
    const result = await getLearnerProfile(refusing);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("no");
  });
});

describe("the MCP server", () => {
  test("serves exactly the two read tools over the MCP protocol", async () => {
    const server = buildMcpServer(mcpCaller(courseWithACard(), 60 * DAY));
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(["get_due_reviews", "get_learner_profile"]);
      const due = await client.callTool({ name: "get_due_reviews", arguments: {} });
      expect(json(due as { content: { text: string }[] })).toMatchObject({ count: 1 });
    } finally {
      await client.close();
    }
  });
});

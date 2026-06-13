import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, resolvePaths, runDaemon } from "@tuitor/daemon";
import {
  type DispatchRequest,
  type DispatchResponse,
  DispatchResponse as DispatchResponseSchema,
  type Hello,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { connect, type Socket } from "bun";
import {
  buildMcpServer,
  getDueReviews,
  getLearnerProfile,
  type McpCaller,
  recordOutcome,
} from "../src/mcp";

// The learner-model MCP server (v0.2; roadmap 02 D-8). Tool-level tests against a REAL daemon socket
// (runDaemon, an in-process daemon bound to a Unix socket): get_due_reviews shape, record_outcome ->
// an attempt Signal -> FSRS state moves, the judged-outcome refusal at the tool boundary, and the
// experimental marker on every tool description. The handlers run over an McpCaller seam, so they
// exercise the real Dispatch front door as the `mcp` caller, exactly as the stdio server would.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;
let sockets: Socket<SockState>[] = [];

type SockState = { buffer: string; waiters: ((v: unknown) => void)[] };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-mcp-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});

afterEach(async () => {
  for (const s of sockets) s.end();
  sockets = [];
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

// A raw socket client that handshakes and sends one envelope at a time. Used to set up the daemon
// state (renderer role) and to back the McpCaller (mcp role).
async function openClient(): Promise<{
  send: (req: DispatchRequest) => Promise<DispatchResponse>;
}> {
  const socketPath = resolvePaths(env).socketPath;
  const socket = await connect<SockState>({
    unix: socketPath,
    socket: {
      open(s) {
        s.data = { buffer: "", waiters: [] };
      },
      data(s, chunk) {
        s.data.buffer += chunk.toString("utf8");
        let nl = s.data.buffer.indexOf("\n");
        while (nl !== -1) {
          const line = s.data.buffer.slice(0, nl);
          s.data.buffer = s.data.buffer.slice(nl + 1);
          if (line.trim().length > 0) {
            const w = s.data.waiters.shift();
            if (w) w(JSON.parse(line));
          }
          nl = s.data.buffer.indexOf("\n");
        }
      },
    },
  });
  sockets.push(socket);
  const next = (): Promise<unknown> => new Promise((r) => socket.data.waiters.push(r));
  const reply = next();
  const hello: Hello = { kind: "hello", protocolVersion: PROTOCOL_VERSION };
  socket.write(`${JSON.stringify(hello)}\n`);
  await reply;
  return {
    send(req) {
      const frame = next();
      socket.write(`${JSON.stringify(req)}\n`);
      return frame.then((v) => DispatchResponseSchema.parse(v));
    },
  };
}

// Set up a Track/Session with one scheduled, due Item (MCQ), so record_outcome has a real review
// target. Returns the item id and a renderer `call` for assertions.
async function setupDueItem(): Promise<{
  item: string;
  rendererCall: (
    method: string,
    params: Record<string, unknown>,
    nowMs: number,
  ) => Promise<DispatchResponse>;
}> {
  const client = await openClient();
  const SESSION = "setup-sess";
  let n = 0;
  const call = (method: string, params: Record<string, unknown>, nowMs: number) =>
    client.send({
      protocolVersion: PROTOCOL_VERSION,
      callId: `setup-${n++}`,
      caller: "renderer",
      method,
      params: { ...params, session: SESSION },
      context: { nowMs, session: SESSION },
    });
  let t = 1_000_000;
  const now = () => (t += 1000);
  await call("openTrack", { id: "trk", topic: "Rust" }, now());
  await call("openSession", { id: SESSION, track: "trk" }, now());
  await call("upsertConcept", { id: "c1", label: "Borrowing", track: "trk", prereqs: [] }, now());
  await call("openActivity", { id: "a1", session: SESSION, kind: "quiz" }, now());
  await call(
    "propose",
    {
      proposal: {
        id: "it1",
        graderType: "deterministic",
        prompt: "Which?",
        body: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
        hints: [
          { level: 1, text: "h1" },
          { level: 2, text: "h2" },
          { level: 3, text: "h3" },
        ],
        artifactRef: { artifact: "prefab", name: "quiz", props: {} },
        conceptLinks: ["c1"],
        activityId: "a1",
      },
    },
    now(),
  );
  await call("ratify", { item: "it1", verdict: "kept" }, now());
  await call("schedule", { item: "it1" }, now());
  return { item: "it1", rendererCall: call };
}

// An McpCaller over a fresh socket, as the `mcp` caller, injecting `session` into params + context.
async function mcpCaller(session?: string): Promise<McpCaller> {
  const client = await openClient();
  let n = 0;
  return {
    send(method, params, nowMs) {
      const withSession = session && "session" in params ? { ...params, session } : params;
      return client.send({
        protocolVersion: PROTOCOL_VERSION,
        callId: `mcp-${n++}`,
        caller: "mcp",
        method,
        params: withSession,
        context: session ? { nowMs, session } : { nowMs },
      });
    },
  };
}

function parseToolJson(result: { content: { text: string }[]; isError?: boolean }): unknown {
  expect(result.isError).toBeFalsy();
  const text = result.content[0]?.text ?? "";
  return JSON.parse(text);
}

describe("MCP get_due_reviews", () => {
  test("returns the due review queue shape (item, prompt, concepts)", async () => {
    await setupDueItem();
    const caller = await mcpCaller();
    const out = await getDueReviews(caller, 2_000_000);
    const v = parseToolJson(out) as { count: number; due: { item: string; prompt: string }[] };
    expect(v.count).toBe(1);
    expect(v.due[0]?.item).toBe("it1");
    expect(v.due[0]?.prompt).toBe("Which?");
  });
});

describe("MCP get_learner_profile", () => {
  test("maps onto the dueReviews + mastery read surface", async () => {
    await setupDueItem();
    const caller = await mcpCaller();
    const out = await getLearnerProfile(caller, 2_000_000);
    const v = parseToolJson(out) as { dueCount: number; concepts: { concept: string }[] };
    expect(v.dueCount).toBe(1);
    expect(v.concepts.map((c) => c.concept)).toContain("c1");
  });
});

describe("MCP record_outcome", () => {
  test("a self-asserted outcome records an attempt Signal and moves FSRS state", async () => {
    const { item, rendererCall } = await setupDueItem();
    // FSRS before: the scheduled card's due time (from the ratify+schedule above).
    const before = await rendererCall("itemState", { item }, 2_000_000);
    const beforeDue = (before.result as { value: { fsrs?: { due: string } } }).value.fsrs?.due;

    const caller = await mcpCaller("mcp:review");
    // Bootstrap the MCP review session+activity the same way runMcp does.
    await caller.send(
      "learnTrack",
      { track: "track:mcp-review", topic: "MCP review", session: "mcp:review" },
      3_000_000,
    );
    await caller.send(
      "openActivity",
      { id: "mcp-act", session: "mcp:review", kind: "review" },
      3_000_001,
    );
    const ensure = async () => ({ session: "mcp:review", activity: "mcp-act" });

    // A 'good' self-grade at a time AFTER the due time -> the Registrar reschedules (the card was due).
    const out = await recordOutcome(caller, ensure, { item, selfGrade: "good" }, 5_000_000_000);
    expect(out.isError).toBeFalsy();

    const after = await rendererCall("itemState", { item }, 5_000_000_001);
    const afterDue = (after.result as { value: { fsrs?: { due: string } } }).value.fsrs?.due;
    // The due time advanced — the attempt rode the ordinary record route and the Grader rescheduled.
    expect(afterDue).not.toBe(beforeDue);
  });

  test("a judged GradeReport is refused at the tool boundary with a helpful message", async () => {
    const { item } = await setupDueItem();
    const caller = await mcpCaller("mcp:review");
    const ensure = async () => ({ session: "mcp:review", activity: "mcp-act" });
    // Neither selfGrade nor correct supplied (a judged outcome would arrive this way — it has no
    // admissible field) -> the boundary refuses, naming the judge.
    const out = await recordOutcome(caller, ensure, { item }, 1);
    expect(out.isError).toBe(true);
    expect(out.content[0]?.text).toContain("judged grading is the daemon judge's job");
  });

  test("both selfGrade and correct is refused (exactly one is required)", async () => {
    const { item } = await setupDueItem();
    const caller = await mcpCaller("mcp:review");
    const ensure = async () => ({ session: "mcp:review", activity: "mcp-act" });
    const out = await recordOutcome(caller, ensure, { item, selfGrade: "good", correct: true }, 1);
    expect(out.isError).toBe(true);
  });
});

describe("MCP server build", () => {
  test("every tool description carries the EXPERIMENTAL marker", async () => {
    const caller = await mcpCaller();
    const server = buildMcpServer(
      caller,
      () => 0,
      async () => ({ session: "s", activity: "a" }),
    );
    // Reach into the registered tools to assert the marker (the SDK keeps them on the server).
    const tools = (
      server as unknown as { _registeredTools: Record<string, { description?: string }> }
    )._registeredTools;
    const names = Object.keys(tools);
    expect(names).toEqual(
      expect.arrayContaining(["get_due_reviews", "get_learner_profile", "record_outcome"]),
    );
    for (const name of names) {
      expect(tools[name]?.description ?? "").toContain("EXPERIMENTAL");
    }
  });
});

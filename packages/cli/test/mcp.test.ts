import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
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
  createReviewItem,
  getDueReviews,
  getLearnerProfile,
  MCP_SURFACE,
  MCP_SURFACE_VERSION,
  type McpCaller,
  recordOutcome,
} from "../src/mcp";

// The learner-model MCP server (v0.2; STABLE since v1.0, roadmap 06 surface freeze). Tool-level tests
// against a REAL daemon socket (runDaemon, an in-process daemon bound to a Unix socket):
// get_due_reviews shape, record_outcome -> an attempt Signal -> FSRS state moves, the judged-outcome
// refusal at the tool boundary, the graduated STABLE marker on every tool description, and the
// additive deprecation round-trip. The handlers run over an McpCaller seam, so they exercise the real
// Dispatch front door as the `mcp` caller, exactly as the stdio server would.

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

describe("MCP create_review_item", () => {
  // Bootstrap the MCP review session+activity the same way runMcp does, then hand back the caller and
  // the ensureSession the handlers run over — exactly the seam createReviewItem/getDueReviews share.
  async function reviewSession(): Promise<{
    caller: McpCaller;
    ensure: () => Promise<{ session: string; activity: string }>;
  }> {
    const caller = await mcpCaller("mcp:review");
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
    return { caller, ensure };
  }

  // Read a stored Item back through the renderer's itemState route (full Item, incl. provenance + hints).
  async function fetchItem(id: string): Promise<{
    provenance: { tainted: boolean };
    hints: { level: number; text: string }[];
  }> {
    const client = await openClient();
    const res = await client.send({
      protocolVersion: PROTOCOL_VERSION,
      callId: "inspect-0",
      caller: "renderer",
      method: "itemState",
      params: { item: id },
      context: { nowMs: 5_000_000 },
    });
    return (
      res.result as {
        value: { provenance: { tainted: boolean }; hints: { level: number; text: string }[] };
      }
    ).value;
  }

  test("proposes+ratifies+schedules a flashcard and returns a content-addressed item id", async () => {
    const { caller, ensure } = await reviewSession();
    const out = await createReviewItem(
      caller,
      ensure,
      { concept: "Unix sockets", front: "What is a Unix domain socket?", back: "An IPC endpoint." },
      4_000_000,
    );
    const v = parseToolJson(out) as { item: string; concept: string; scheduled: boolean };
    expect(v.scheduled).toBe(true);
    expect(v.item).toMatch(/^mcp-item:[0-9a-f]{16}$/);
    expect(v.concept).toBe("mcp-concept:unix-sockets");
  });

  test("re-saving the same card is idempotent (same id, alreadyExisted, no crash)", async () => {
    const { caller, ensure } = await reviewSession();
    const card = { concept: "Idempotency", front: "Is this a no-op?", back: "Yes." };
    const first = parseToolJson(await createReviewItem(caller, ensure, card, 4_000_000)) as {
      item: string;
      alreadyExisted?: boolean;
    };
    const second = parseToolJson(await createReviewItem(caller, ensure, card, 4_000_001)) as {
      item: string;
      alreadyExisted?: boolean;
    };
    expect(first.alreadyExisted).toBeFalsy();
    expect(second.item).toBe(first.item);
    expect(second.alreadyExisted).toBe(true);
  });

  test("two cards whose fronts only differ in punctuation get distinct ids (no collision)", async () => {
    const { caller, ensure } = await reviewSession();
    const a = parseToolJson(
      await createReviewItem(
        caller,
        ensure,
        { concept: "C", front: "What is X?", back: "one" },
        4_000_000,
      ),
    ) as { item: string; scheduled: boolean };
    const b = parseToolJson(
      await createReviewItem(
        caller,
        ensure,
        { concept: "C", front: "What is X!", back: "two" },
        4_000_100,
      ),
    ) as { item: string; scheduled: boolean };
    // A slug(front) id would collapse both to "mcp-item:what-is-x"; content addressing keeps them apart.
    expect(a.item).not.toBe(b.item);
    expect(a.scheduled).toBe(true);
    expect(b.scheduled).toBe(true);
  });

  test("the created Item is born untrusted (foreign-agent text propagates per ADR-0027)", async () => {
    const { caller, ensure } = await reviewSession();
    const v = parseToolJson(
      await createReviewItem(
        caller,
        ensure,
        { concept: "Taint", front: "Does MCP text taint?", back: "Yes — it is the carrier." },
        4_000_000,
      ),
    ) as { item: string };
    const item = await fetchItem(v.item);
    expect(item.provenance.tainted).toBe(true);
  });

  test("the created Item then appears in get_due_reviews", async () => {
    const { caller, ensure } = await reviewSession();
    const v = parseToolJson(
      await createReviewItem(
        caller,
        ensure,
        { concept: "WAL mode", front: "Why WAL?", back: "Concurrent reads during a write." },
        4_000_000,
      ),
    ) as { item: string };
    // A read-only caller (no session) drives get_due_reviews against the same daemon — the scheduled
    // flashcard is due (FSRS init from schedule) and surfaces with its prompt + linked Concept.
    const reader = await mcpCaller();
    const due = parseToolJson(await getDueReviews(reader, 5_000_000)) as {
      count: number;
      due: { item: string; prompt: string; concepts: string[] }[];
    };
    const card = due.due.find((d) => d.item === v.item);
    expect(card).toBeDefined();
    expect(card?.prompt).toBe("Why WAL?");
    expect(card?.concepts).toContain("mcp-concept:wal-mode");
  });

  test("a missing/empty field is refused at the tool boundary", async () => {
    const { caller, ensure } = await reviewSession();
    // Drive a REAL tools/call over an in-memory transport pair, so the SDK runs its actual zod
    // inputSchema validation — exactly the boundary an external host client crosses. An empty `back`
    // violates min(1); the SDK rejects the request before the handler runs, so callTool throws and no
    // half-authored Item is ever proposed.
    const server = buildMcpServer(caller, () => 4_000_000, ensure);
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const res = await client.callTool({
      name: "create_review_item",
      arguments: { concept: "x", front: "y", back: "" },
    });
    expect(res.isError).toBe(true);
    await client.close();
  });

  test("the synthesized hint ladder has exactly 3 non-empty levels", async () => {
    const { caller, ensure } = await reviewSession();
    const v = parseToolJson(
      await createReviewItem(
        caller,
        ensure,
        { concept: "FSRS", front: "What does FSRS schedule?", back: "The next review interval." },
        4_000_000,
      ),
    ) as { item: string };
    const item = await fetchItem(v.item);
    expect(item.hints).toHaveLength(3);
    expect(item.hints.map((h) => h.level).sort()).toEqual([1, 2, 3]);
    expect(item.hints.every((h) => h.text.trim().length > 0)).toBe(true);
  });

  test("a blank supplied hint rung falls through to the synthesized one (never empty-text)", async () => {
    const { caller, ensure } = await reviewSession();
    const v = parseToolJson(
      await createReviewItem(
        caller,
        ensure,
        // The middle rung is blank — buildHintLadder must fill it from the synthesized ladder, not
        // emit a level-2 with empty text (which Hint.text=min(1) would reject at propose).
        {
          concept: "Padding",
          front: "Sparse hints?",
          back: "answer",
          hints: ["custom L1", "   ", ""],
        },
        4_000_000,
      ),
    ) as { item: string };
    const item = await fetchItem(v.item);
    expect(item.hints).toHaveLength(3);
    expect(item.hints.every((h) => h.text.trim().length > 0)).toBe(true);
    expect(item.hints[0]?.text).toBe("custom L1");
  });
});

describe("MCP server build", () => {
  function registeredTools(
    overrides?: Partial<typeof MCP_SURFACE>,
  ): Record<string, { description?: string }> {
    const saved = { ...MCP_SURFACE };
    if (overrides) Object.assign(MCP_SURFACE, overrides);
    // A no-op caller: buildMcpServer only registers tool handlers, it never sends until a tool runs.
    const noopCaller: McpCaller = { send: () => Promise.reject(new Error("not called")) };
    try {
      const server = buildMcpServer(
        noopCaller,
        () => 0,
        async () => ({ session: "s", activity: "a" }),
      );
      // Reach into the registered tools to read each description (the SDK keeps them on the server).
      return (server as unknown as { _registeredTools: Record<string, { description?: string }> })
        ._registeredTools;
    } finally {
      Object.assign(MCP_SURFACE, saved);
    }
  }

  test("the v1 surface has graduated: every v1 tool description carries the STABLE marker, none EXPERIMENTAL", () => {
    const tools = registeredTools();
    // The four v1 tools are the graduated frozen surface. A LATER-appended tool (surface v2's
    // experimental create_lesson_handoff) legitimately carries the EXPERIMENTAL marker until it earns
    // graduation on usage evidence (STABILITY.md) — the graduation claim here is about the v1 four.
    const v1 = ["get_due_reviews", "get_learner_profile", "record_outcome", "create_review_item"];
    expect(Object.keys(tools)).toEqual(expect.arrayContaining(v1));
    for (const name of v1) {
      const desc = tools[name]?.description ?? "";
      // STABLE (MCP surface vN). — the graduated, frozen marker; the experimental wording is gone.
      expect(desc).toContain(`STABLE (MCP surface v${MCP_SURFACE_VERSION})`);
      expect(desc).not.toContain("EXPERIMENTAL");
    }
  });

  test("a deprecation marker round-trips into the tool description (additive, never silent)", () => {
    // Mark one tool deprecated via the surface table (the additive deprecation mechanism). The
    // description must then carry the DEPRECATED marker with since/removeAfter/replacement/reason —
    // a host client (and the changelog) reads the deprecation uniformly, at the tool boundary.
    const tools = registeredTools({
      record_outcome: {
        tier: "deprecated",
        since: 1,
        deprecated: {
          deprecated: true,
          since: "1.0",
          removeAfter: "2.0",
          replacement: "submit_outcome",
          reason: "renamed for clarity",
        },
      },
    });
    const desc = tools.record_outcome?.description ?? "";
    expect(desc).toContain("DEPRECATED (since 1.0, removed after 2.0; use submit_outcome)");
    expect(desc).toContain("renamed for clarity");
    // The other tools are untouched — the deprecation is scoped to the one marked surface entry.
    expect(tools.get_due_reviews?.description ?? "").toContain("STABLE");
    expect(tools.get_due_reviews?.description ?? "").not.toContain("DEPRECATED");
  });
});

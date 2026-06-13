import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type DispatchResponse,
  type Item,
  Item as ItemSchema,
  PROTOCOL_VERSION,
  type Signal,
} from "@tuitor/schemas";
import { z } from "zod";
import { type Conn, call, connectOrSpawn, disconnect } from "./client";

// The learner-model MCP server (v0.2; roadmap 02 D-8, prerequisites "MCP-lite transport"). The first
// PUBLIC protocol surface: a stdio MCP server exposing three tools — get_due_reviews,
// get_learner_profile, record_outcome — each a thin 1:1 proxy over the daemon socket as the `mcp`
// caller. EXPERIMENTAL (marked in every tool description). Nobody bypasses the Registrar: a write is
// an ordinary attempt Signal through the `record` route, and the tool boundary refuses anything an
// external agent must not submit (a judged GradeReport). Zero-token by construction — it never wakes
// the tutor or the judge, it only reads and records.
//
// Auth/transport: stdio (the host MCP client spawns `tuitor mcp` and speaks JSON-RPC over its
// stdin/stdout). The daemon is auto-spawned like every other CLI path (connectOrSpawn). The MCP
// server is an ordinary unprivileged Dispatch client; the socket's peer-credential check is the
// real boundary, the same one the renderer and agent cross.

// The Dispatch seam the tool handlers run over — send a method + params, get a response. The socket
// client satisfies it in production; a recording stub satisfies it in tests, so the handlers are
// testable against a real daemon socket without ever constructing the MCP transport.
export interface McpCaller {
  send(method: string, params: Record<string, unknown>, nowMs: number): Promise<DispatchResponse>;
}

// The MCP server's own review session (the external agent's review sitting maps to one server run).
// Created lazily on the first record_outcome so a read-only client (get_due_reviews only) never
// writes a session. Idempotent via learnTrack (create-or-reopen) + a single open Activity reused for
// every record this run. record_outcome needs a real Activity (item_attempts.activity_id is an FK)
// and a session with an Episode (the attempt's moment anchors there) — bootstrapping one keeps the
// write path the ordinary record route, not a special case.
const MCP_TRACK = "track:mcp-review";
const MCP_TOPIC = "MCP review";

export type McpReviewState = { session: string; activity: string } | undefined;

function unwrap(
  res: DispatchResponse,
): { ok: true; value: unknown } | { ok: false; message: string } {
  if (res.result.outcome === "ok") return { ok: true, value: res.result.value };
  if (res.result.outcome === "refusal") return { ok: false, message: res.result.refusal.reason };
  return { ok: false, message: res.result.error.message };
}

// One MCP tool result: the JSON-RPC content the SDK returns to the host client. A failure surfaces
// as an error result (isError) carrying the daemon's message, never a thrown exception across the
// transport — an external agent reads the refusal/error text and adjusts.
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
function textResult(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}
function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

// get_due_reviews: the scheduled Items whose FSRS due time has arrived (the review queue). A 1:1
// proxy over the `dueReviews` read. Returns a small per-Item shape — id, prompt, the linked Concepts
// — the learner-model surface an external agent reads, never the full stored Item (the rubric/answer
// stay daemon-side).
export async function getDueReviews(caller: McpCaller, nowMs: number): Promise<ToolResult> {
  const res = unwrap(await caller.send("dueReviews", {}, nowMs));
  if (!res.ok) return errorResult(res.message);
  const items = z.array(ItemSchema).parse(res.value);
  return textResult({
    count: items.length,
    due: items.map((i) => ({ item: i.id, prompt: i.prompt, concepts: i.conceptLinks })),
  });
}

// get_learner_profile: the learner-model read surface — the due-review picture plus mastery per
// Concept the due Items touch. Maps onto dueReviews + mastery; no agent, no tokens. Mastery is the
// honest two-number view (coverage × retention); an unexplored Concept reports undefined mastery,
// never a fake zero.
export async function getLearnerProfile(caller: McpCaller, nowMs: number): Promise<ToolResult> {
  const dueRes = unwrap(await caller.send("dueReviews", {}, nowMs));
  if (!dueRes.ok) return errorResult(dueRes.message);
  const items = z.array(ItemSchema).parse(dueRes.value);
  const concepts = [...new Set(items.flatMap((i) => i.conceptLinks))];
  const mastery: { concept: string; mastery: number | null; coverage: number }[] = [];
  for (const concept of concepts) {
    const mRes = unwrap(await caller.send("mastery", { concept }, nowMs));
    if (!mRes.ok) continue; // a concept the read can't resolve is simply omitted, never a hard fail
    const m = mRes.value as { coverage: number; mastery: number | undefined };
    mastery.push({ concept, mastery: m.mastery ?? null, coverage: m.coverage });
  }
  return textResult({ dueCount: items.length, concepts: mastery });
}

// The outcome an external agent may self-assert through record_outcome. A judged GradeReport is NOT
// admissible: judged grading is the daemon judge's job behind the Grader seam (a guessing external
// judge corrupts months of scheduling), so the tool boundary refuses it with a helpful message. A
// self-asserted four-button grade or a deterministic correct/incorrect is fine — both are honest
// learner-side facts, recorded as an ordinary attempt Signal through the Registrar.
const RecordOutcomeInput = {
  item: z.string(),
  // Exactly one of `selfGrade` (the four-button scale) or `correct` (deterministic) — the two
  // admissible, non-judged outcome shapes. Both optional in the schema; the handler refuses neither-
  // or-both with a helpful message rather than guessing.
  selfGrade: z.enum(["again", "hard", "good", "easy"]).optional(),
  correct: z.boolean().optional(),
};

// record_outcome: submit a review attempt for an Item. Carries context 'review' always (this is the
// review surface, never a lesson). The outcome is self-asserted or deterministic — a judged
// GradeReport is refused at the boundary. The write rides the ordinary `record` route as the `mcp`
// caller, so the Registrar's rules (the Item must exist, etc.) apply exactly as for any client.
export async function recordOutcome(
  caller: McpCaller,
  ensureSession: () => Promise<{ session: string; activity: string }>,
  input: { item: string; selfGrade?: "again" | "hard" | "good" | "easy"; correct?: boolean },
  nowMs: number,
): Promise<ToolResult> {
  const hasSelf = input.selfGrade !== undefined;
  const hasDet = input.correct !== undefined;
  if (hasSelf === hasDet) {
    return errorResult(
      "record_outcome needs exactly one of `selfGrade` (a self-asserted again|hard|good|easy) or " +
        "`correct` (a deterministic true|false). A judged GradeReport is not accepted over MCP — " +
        "judged grading is the daemon judge's job behind the Grader seam.",
    );
  }
  const { session, activity } = await ensureSession();
  const outcome: Extract<Signal, { kind: "attempted" }>["outcome"] =
    input.selfGrade !== undefined
      ? { adapter: "self_asserted", selfGrade: input.selfGrade }
      : { adapter: "deterministic", correct: input.correct ?? false };
  const signal: Signal = {
    kind: "attempted",
    item: input.item,
    activity,
    response: "(mcp)",
    outcome,
    hintsUsed: 0,
    context: "review",
  };
  const res = unwrap(await caller.send("record", { signal, session }, nowMs));
  if (!res.ok) return errorResult(res.message);
  return textResult({ recorded: true, item: input.item });
}

// Build the MCP server with the three tools registered over `caller`. `clock` supplies nowMs (a wall
// clock in production — the MCP server is a client, the daemon journals against its own injected
// clock). `ensureSession` lazily bootstraps the review session+activity on the first write. Pure
// wiring, no transport — the caller connects the returned server to a transport (stdio in
// production, an in-memory pair in tests).
export function buildMcpServer(
  caller: McpCaller,
  clock: () => number,
  ensureSession: () => Promise<{ session: string; activity: string }>,
): McpServer {
  const server = new McpServer({ name: "tuitor-learner-model", version: "0.2.0-dev" });
  server.registerTool(
    "get_due_reviews",
    {
      description:
        "EXPERIMENTAL. The learner's due review queue: scheduled Items whose spaced-repetition due " +
        "time has arrived, as { item, prompt, concepts }. Read-only; zero tokens.",
      inputSchema: {},
    },
    async () => getDueReviews(caller, clock()),
  );
  server.registerTool(
    "get_learner_profile",
    {
      description:
        "EXPERIMENTAL. The learner-model snapshot: due-review count plus per-Concept mastery " +
        "(coverage × retention; null mastery means unexplored, never failing). Read-only; zero tokens.",
      inputSchema: {},
    },
    async () => getLearnerProfile(caller, clock()),
  );
  server.registerTool(
    "record_outcome",
    {
      description:
        "EXPERIMENTAL. Record a review attempt for an Item. Provide exactly one of `selfGrade` " +
        "(again|hard|good|easy) or `correct` (true|false). Recorded as an ordinary review attempt " +
        "through the Registrar — a judged GradeReport is NOT accepted here (that is the daemon " +
        "judge's job). Zero tokens.",
      inputSchema: RecordOutcomeInput,
    },
    async (input) => recordOutcome(caller, ensureSession, input, clock()),
  );
  return server;
}

// Wrap a live socket Conn as an McpCaller. The MCP server is the renderer-role learner side over the
// `mcp` caller; it injects the review session into the context+params of writes (reads carry no
// session). callId is counter-backed so journal partitioning is stable per server run.
function socketMcpCaller(conn: Conn, sessionRef: () => string | undefined): McpCaller {
  let n = 0;
  return {
    send(method, params, nowMs) {
      const session = sessionRef();
      const withSession = session && "session" in params ? { ...params, session } : params;
      return call(conn, {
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

// `tuitor mcp`: run the experimental learner-model MCP server over stdio. Auto-spawns the daemon
// (connectOrSpawn) like every other CLI path, then serves JSON-RPC on stdin/stdout until the host
// client closes the transport. The review session+activity bootstrap is lazy (first write only), so
// a host that only reads never opens a session.
export async function runMcp(env: Record<string, string | undefined> = process.env): Promise<void> {
  const conn = await connectOrSpawn(env);
  const clock = () => Date.now();
  let review: McpReviewState;
  const caller = socketMcpCaller(conn, () => review?.session);

  // Bootstrap the review session+activity once, idempotently. learnTrack creates-or-reopens the MCP
  // review Track and opens a fresh session; openActivity opens the review Activity the attempts
  // anchor to. Reused for every record this server run.
  const ensureSession = async (): Promise<{ session: string; activity: string }> => {
    if (review) return review;
    const now = clock();
    const session = `mcp:${now}`;
    const activity = `mcp-act:${now}`;
    // A failed bootstrap must surface here, not as a confusing FK error on the first record_outcome
    // (CLAUDE.md: never swallow). Memoize `review` only after both steps succeed.
    const track = unwrap(
      await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `mcp-boot-track`,
        caller: "mcp",
        method: "learnTrack",
        params: { track: MCP_TRACK, topic: MCP_TOPIC, session },
        context: { nowMs: now, session },
      }),
    );
    if (!track.ok) throw new Error(`MCP review bootstrap failed at learnTrack: ${track.message}`);
    const act = unwrap(
      await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `mcp-boot-act`,
        caller: "mcp",
        method: "openActivity",
        params: { id: activity, session, kind: "review" },
        context: { nowMs: now, session },
      }),
    );
    if (!act.ok) throw new Error(`MCP review bootstrap failed at openActivity: ${act.message}`);
    review = { session, activity };
    return review;
  };

  const server = buildMcpServer(caller, clock, ensureSession);
  const transport = new StdioServerTransport();
  // Closing the transport (the host client disconnected) ends the server run; drop the socket too.
  transport.onclose = () => {
    disconnect(conn);
    process.exit(0);
  };
  await server.connect(transport);
}

// Re-exported so tests share the Item type without importing schemas twice.
export type { Item };

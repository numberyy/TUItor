import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type DispatchResponse,
  DueCard,
  PROTOCOL_VERSION,
  SkillMap,
  TrackSummary,
} from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "./client";

// The learner-model MCP server: a stdio MCP server with two read-only tools over the daemon socket,
// as the `mcp` caller. get_due_reviews lists the cards due now; get_learner_profile lists every
// course with its skill map. It writes nothing and never wakes the tutor: zero tokens.
//
// Transport: stdio (the host MCP client spawns `tuitor mcp` and speaks JSON-RPC over its
// stdin/stdout). The daemon is auto-spawned like every other CLI path (connectOrSpawn). The socket's
// filesystem-permission boundary is the real boundary, the same one the renderer and agent cross.

// One Dispatch read as the `mcp` caller. Reads carry no session.
export type McpCaller = (
  method: string,
  params: Record<string, unknown>,
) => Promise<DispatchResponse>;

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

// The read's value, or an error result carrying the daemon's message: an external agent reads the
// refusal/error text, never a thrown exception across the transport.
async function read(
  caller: McpCaller,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ ok: true; value: unknown } | { ok: false; error: ToolResult }> {
  const res = await caller(method, params);
  if (res.result.outcome === "ok") return { ok: true, value: res.result.value };
  const message =
    res.result.outcome === "refusal" ? res.result.refusal.reason : res.result.error.message;
  return { ok: false, error: { content: [{ type: "text", text: message }], isError: true } };
}

function textResult(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

// get_due_reviews: the cards due now across every course. The model answer stays daemon-side.
export async function getDueReviews(caller: McpCaller): Promise<ToolResult> {
  const res = await read(caller, "dueCards");
  if (!res.ok) return res.error;
  const cards = DueCard.array().parse(res.value);
  return textResult({
    count: cards.length,
    due: cards.map((c) => ({
      course: c.topic,
      concept: c.label,
      kind: c.question.kind,
      question: c.question.text,
    })),
  });
}

// get_learner_profile: every course, newest first, with its level (0-5) per subskill (and the
// provisional level a placement answer gave, until a second check confirms it), the level it aims
// for, its due cards and the misconceptions the tutor named.
export async function getLearnerProfile(caller: McpCaller): Promise<ToolResult> {
  const res = await read(caller, "tracks");
  if (!res.ok) return res.error;
  const courses = [];
  for (const track of TrackSummary.array().parse(res.value)) {
    const map = await read(caller, "skillMap", { track: track.id });
    if (!map.ok) return map.error;
    const m = SkillMap.parse(map.value);
    courses.push({
      course: m.topic,
      phase: m.phase,
      targetLevel: m.targetLevel,
      due: track.due,
      concepts: m.concepts.map((c) => ({
        concept: c.label,
        level: c.level,
        ...(c.provisional !== undefined ? { provisional: c.provisional } : {}),
        due: c.due,
        misconceptions: c.misconceptions,
      })),
    });
  }
  return textResult({ courses });
}

// Build the MCP server with both tools registered over `caller`. Pure wiring, no transport: the caller
// connects the returned server to a transport (stdio in production, an in-memory pair in tests).
export function buildMcpServer(caller: McpCaller): McpServer {
  const server = new McpServer({ name: "tuitor-learner-model", version: "2.0.0" });
  server.registerTool(
    "get_due_reviews",
    {
      description:
        "The learner's review queue: the cards due now, as { course, concept, kind, question }. " +
        "Read-only; zero tokens.",
      inputSchema: {},
    },
    async () => getDueReviews(caller),
  );
  server.registerTool(
    "get_learner_profile",
    {
      description:
        "Every course the learner has, newest first: its phase, the level it aims for, its due cards, " +
        "and per subskill the level (0-5), a provisional level from the placement test until a second " +
        "check confirms it, and the misconceptions the tutor saw. Read-only; zero tokens.",
      inputSchema: {},
    },
    async () => getLearnerProfile(caller),
  );
  return server;
}

// `tuitor mcp`: run the learner-model MCP server over stdio until the host client closes the
// transport.
export async function runMcp(env: Record<string, string | undefined> = process.env): Promise<void> {
  const conn: Conn = await connectOrSpawn(env);
  let n = 0;
  const caller: McpCaller = (method, params) =>
    call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `mcp-${n++}`,
      caller: "mcp",
      method,
      params,
      context: { nowMs: Date.now() },
    });
  const server = buildMcpServer(caller);
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    disconnect(conn);
    process.exit(0);
  };
  await server.connect(transport);
}

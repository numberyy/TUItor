import { readFileSync } from "node:fs";
import { z } from "zod";
import { connectAgent, disconnectAgent, emitMove, nextDigest, runWakeLoop } from "./client";
import { type ProviderModelConfig, readProviderConfig } from "./config";
import { type ConversationEntry, renderDigest } from "./context";
import { assertContextFits, buildFrozenContext, createPiSession, type PiSessionDeps } from "./pi";
import type { AgentPort } from "./port";
import { type Script, ScriptedAgent } from "./scripted";

// The tuitor-agent process entrypoint (ADR-0017): tuitord spawns and supervises this child; it
// is an ordinary Dispatch client with no special privileges. It connects to the daemon's
// socket, handshakes, subscribes to its session's Digests, and drives whichever AgentPort
// adapter is configured. v0.1 ships two adapters: the deterministic scripted adapter (this
// file's `scripted` mode, the token-free integration driver) and the pi adapter (`pi` mode).
//
// Config arrives by environment, since tuitord spawns the process: TUITOR_AGENT_SOCKET (the
// daemon socket), TUITOR_AGENT_SESSION (the session to drive), TUITOR_AGENT_ADAPTER
// ("scripted"|"pi"), TUITOR_AGENT_SCRIPT (the script fixture path for scripted), and
// TUITOR_DATA_DIR (the pi session-file dir + provider/model env for pi). The scripted clock is a
// monotonic injected step (deterministic, no model latency to time); the pi loop is woken by
// Digests and parks between them.

const AgentConfig = z.object({
  socket: z.string(),
  session: z.string(),
  adapter: z.enum(["scripted", "pi"]),
  scriptPath: z.string().optional(),
  dataDir: z.string().optional(),
});
type AgentConfig = z.infer<typeof AgentConfig>;

export function readConfig(env: Record<string, string | undefined>): AgentConfig {
  return AgentConfig.parse({
    socket: env.TUITOR_AGENT_SOCKET,
    session: env.TUITOR_AGENT_SESSION,
    adapter: env.TUITOR_AGENT_ADAPTER ?? "scripted",
    scriptPath: env.TUITOR_AGENT_SCRIPT,
    dataDir: env.TUITOR_DATA_DIR,
  });
}

// The script fixture validates as data on load — a malformed step fails here, loudly, before
// the agent ever connects, rather than mid-session. The shape mirrors Script in scripted.ts;
// moves carry an arbitrary params object (the Dispatch route validates the inner shape).
const ScriptSchema = z.array(
  z.object({
    match: z.object({
      reason: z.enum(["learner_message", "mechanical_burst", "idle"]).optional(),
      session: z.string().optional(),
      summaryIncludes: z.array(z.string()).optional(),
    }),
    moves: z.array(
      z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("dispatch"),
          call: z.object({ method: z.string(), params: z.record(z.string(), z.unknown()) }),
        }),
        z.object({ kind: z.literal("branch"), label: z.string().optional() }),
        z.object({ kind: z.literal("rewind"), to: z.string() }),
      ]),
    ),
  }),
) satisfies z.ZodType<Script>;

export function loadScript(path: string): Script {
  return ScriptSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

function buildPort(config: AgentConfig): AgentPort {
  if (!config.scriptPath) {
    throw new Error("scripted adapter requires TUITOR_AGENT_SCRIPT");
  }
  return new ScriptedAgent(loadScript(config.scriptPath));
}

// Run the agent against a live daemon until the wake loop is stopped (the process exits when
// tuitord kills it, or when its stop flag is set). The scripted adapter uses a monotonic injected
// step so its session is deterministic and replays byte-stably; the pi adapter runs the model
// loop. The adapter is chosen by config — both are ordinary Dispatch clients (ADR-0017).
export async function runAgent(env: Record<string, string | undefined>): Promise<void> {
  const config = readConfig(env);
  if (config.adapter === "pi") return runPiAgent(env, config);
  const port = buildPort(config);
  const conn = await connectAgent(config.socket, config.session);
  let t = 0;
  const clock = () => (t += 1);
  const stop = { stopped: false };
  const shutdown = () => {
    stop.stopped = true;
    disconnectAgent(conn);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await runWakeLoop(conn, port, clock, stop);
}

// The pi-backed wake loop. Each tutoring tool emits its Dispatch move through the live connection
// (emitMove), so the model's tool calls reach the daemon as the `agent` caller exactly as the
// scripted adapter's moves do. On each pushed Digest the loop appends it to the assembler's
// append-only conversation, asserts the context still fits the budget (loud failure before the
// model is prompted — pi swallows in-hook errors, see assertContextFits), and prompts the model
// with the rendered Digest. Respawn warm-resumes by construction (ADR-0017): the pi session file
// under the data dir plus Registrar state carry the session across a crash; a fresh child rebuilds
// the same assembler inputs and continues. The profile snapshot is a stub in v0.1 (the Registrar's
// learnerProfile read wires in with the CLI resume flow, step 10).
export async function runPiAgent(
  env: Record<string, string | undefined>,
  config: AgentConfig,
): Promise<void> {
  if (!config.dataDir) throw new Error("pi adapter requires TUITOR_DATA_DIR");
  const provider: ProviderModelConfig = readProviderConfig(env);
  const conn = await connectAgent(config.socket, config.session);

  // The assembler's append-only conversation; the wake loop appends Digests, the context hook
  // renders the whole array on every LLM call (ADR-0011, append-only).
  const conversation: ConversationEntry[] = [];
  // The injected clock advances once per wake, not per move — every Dispatch move a wake emits
  // shares that wake's timestamp, matching the scripted adapter's per-wake cadence (it calls
  // clock() once per turn). Stamping per-move would make replay timing meaningless; per-wake
  // keeps the two adapters' journaled cadence honest and aligned.
  let wake = 0;
  const monotonic = () => wake;
  const deps: PiSessionDeps = {
    config: provider,
    dataDir: config.dataDir,
    emit: (move) => emitMove(conn, move.call, monotonic()),
    frozen: buildFrozenContext("(profile snapshot pending the resume flow, step 10)"),
    conversation,
  };
  const { session } = await createPiSession(deps);

  const stop = { stopped: false };
  const shutdown = () => {
    stop.stopped = true;
    session.dispose();
    disconnectAgent(conn);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  while (!stop.stopped) {
    const digest = await nextDigest(conn);
    if (stop.stopped) return;
    wake += 1;
    conversation.push({ kind: "digest", digest });
    assertContextFits(deps);
    await session.prompt(renderDigest(digest));
  }
}

if (import.meta.main) {
  await runAgent(process.env);
}

import { readFileSync } from "node:fs";
import { z } from "zod";
import { connectAgent, disconnectAgent, runWakeLoop } from "./client";
import { readProviderConfig } from "./config";
import { type ModelCall, modelCallFor } from "./model";
import type { AgentPort } from "./port";
import { type Script, ScriptedAgent } from "./scripted";
import { TutorAgent } from "./tutor";

// The tuitor-agent process entrypoint (ADR-0017): tuitord spawns and supervises this child; it
// is an ordinary Dispatch client with no special privileges. It connects to the daemon's
// socket, handshakes, subscribes to its session's Digests, and drives whichever AgentPort
// adapter is configured: the deterministic scripted adapter (the token-free integration driver)
// or the model adapter (tutor.ts, the Socratic loop).
//
// Config arrives by environment, since tuitord spawns the process: TUITOR_AGENT_SOCKET (the
// daemon socket), TUITOR_AGENT_SESSION (the session to drive), TUITOR_AGENT_ADAPTER
// ("scripted"|"model"), TUITOR_AGENT_SCRIPT (the script fixture path for scripted), and
// TUITOR_DATA_DIR (where the Codex login lives) plus the provider/model env for the model.

const AgentConfig = z.object({
  socket: z.string(),
  session: z.string(),
  adapter: z.enum(["scripted", "model"]),
  scriptPath: z.string().optional(),
  dataDir: z.string().optional(),
});
type AgentConfig = z.infer<typeof AgentConfig>;

function readConfig(env: Record<string, string | undefined>): AgentConfig {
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
      session: z.string().optional(),
      textIncludes: z.array(z.string()).optional(),
    }),
    moves: z.array(
      z.object({
        kind: z.literal("dispatch"),
        call: z.object({ method: z.string(), params: z.record(z.string(), z.unknown()) }),
      }),
    ),
  }),
) satisfies z.ZodType<Script>;

function loadScript(path: string): Script {
  return ScriptSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

// Build the configured AgentPort: the scripted adapter from its fixture, or the model adapter over
// the configured provider and model (one model per loop, ADR-0011).
function buildPort(env: Record<string, string | undefined>, config: AgentConfig): AgentPort {
  if (config.adapter === "scripted") {
    if (!config.scriptPath) throw new Error("scripted adapter requires TUITOR_AGENT_SCRIPT");
    return new ScriptedAgent(loadScript(config.scriptPath));
  }
  if (!config.dataDir) throw new Error("model adapter requires TUITOR_DATA_DIR");
  return new TutorAgent({
    model: configuredModel(env, config.dataDir, config.session),
    now: Date.now,
  });
}

// The model that the environment and the sign-in name. A setup that cannot work is a failed call, so the
// learner reads the reason in the lesson; a process that ended here would only be started again and again.
// The load starts at once, so the first question does not wait for it, and a call after a failed load
// tries again: a new `tuitor login` repairs it. A variable does not: this process has the environment
// of the daemon.
function configuredModel(
  env: Record<string, string | undefined>,
  dataDir: string,
  sessionId: string,
): ModelCall {
  const load = async (): Promise<ModelCall> => {
    try {
      return await modelCallFor(readProviderConfig(env), dataDir, sessionId);
    } catch (e) {
      throw new Error(
        `${(e as Error).message} — if you set it after the daemon started, run \`tuitor stop\` first`,
      );
    }
  };
  let loaded = load();
  loaded.catch(() => {});
  return async (context, onEvent) => {
    const model = await loaded.catch(() => (loaded = load()));
    return model(context, onEvent);
  };
}

// Run the agent against a live daemon until the wake loop is stopped (the process exits when
// tuitord kills it). ONE path for both adapters (ADR-0002, ADR-0017): connect, build the
// configured AgentPort, drive it through the one shared wake loop. The loop's clock is a step
// counter, so a scripted session replays byte-stably.
async function runAgent(env: Record<string, string | undefined>): Promise<void> {
  const config = readConfig(env);
  const conn = await connectAgent(config.socket, config.session, () => process.exit(0));
  const port = buildPort(env, config);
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

if (import.meta.main) {
  // tuitord spawns and supervises this child (ADR-0017). If the daemon socket is already gone when we
  // try to connect (ENOENT — the daemon stopped before we came up, the crash-loop the supervisor
  // backs off and eventually gives up on), exit non-zero with ONE clear line rather than dumping a raw
  // connect stack trace as an unhandled rejection. The supervisor watches the exit CODE, so a clean
  // `exit(1)` is the same crash signal — backoff/give-up are unchanged; only the negative-path stderr
  // is quieted so a real future regression is not masked in a log scan (G7). A non-connect failure
  // re-throws loudly (its real stack is the diagnostic).
  await runAgent(process.env).catch((err: unknown) => {
    const e = err as { code?: string; message?: string };
    if (e?.code === "ENOENT" || /failed to connect|connection lost/i.test(e?.message ?? "")) {
      process.stderr.write(`tuitor-agent: daemon socket unavailable, exiting (${e.message})\n`);
      process.exit(1);
    }
    throw err;
  });
}

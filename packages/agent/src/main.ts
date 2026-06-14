import { readFileSync } from "node:fs";
import { type DispatchResponse, type Item, Item as ItemSchema } from "@tuitor/schemas";
import { z } from "zod";
import {
  type AgentConn,
  connectAgent,
  disconnectAgent,
  emitMove,
  emitText,
  emitToolActivity,
  emitTrace,
  runWakeLoop,
} from "./client";
import { type ProviderModelConfig, readProviderConfig } from "./config";
import { createPiAgent, type PiConnEmitters } from "./pi";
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
      z.object({
        kind: z.literal("dispatch"),
        call: z.object({ method: z.string(), params: z.record(z.string(), z.unknown()) }),
      }),
    ),
  }),
) satisfies z.ZodType<Script>;

export function loadScript(path: string): Script {
  return ScriptSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

// Build the configured AgentPort over a live connection (ADR-0002, ADR-0017): the deterministic
// scripted adapter or the pi model adapter. BOTH satisfy the one AgentPort seam and run through
// the one shared wake loop (runAgent below) — there is no parallel pi loop. The scripted adapter
// is fixture data (a script path); the pi adapter fetches its profile snapshot once (ADR-0011)
// and wires the connection emitters the pi session calls. Returns the port plus an optional
// dispose (pi's trace/session teardown) the shutdown hook runs.
async function buildPort(
  env: Record<string, string | undefined>,
  config: AgentConfig,
  conn: AgentConn,
): Promise<{ port: AgentPort; dispose?: () => void }> {
  if (config.adapter === "scripted") {
    if (!config.scriptPath) throw new Error("scripted adapter requires TUITOR_AGENT_SCRIPT");
    return { port: new ScriptedAgent(loadScript(config.scriptPath)) };
  }
  if (!config.dataDir) throw new Error("pi adapter requires TUITOR_DATA_DIR");
  const provider: ProviderModelConfig = readProviderConfig(env);
  // The real profile snapshot, fetched once at session start (ADR-0011: frozen into the prefix for
  // the whole session — mastery changes arrive as Digest deltas, never edit the cached prefix). The
  // fetch reads at wake 0, before any turn. nowMs is 0 here: the snapshot reads are not journaled
  // tutoring moves, and the wake loop owns the per-turn clock from the first real wake onward.
  const profileSnapshot = await fetchProfileSnapshot(
    (method, params, nowMs) => emitMove(conn, { method, params }, nowMs),
    0,
  );
  // The connection-bound emitters the pi port calls, each parameterized by the wake's nowMs (the
  // shared loop owns the clock). The four transient sinks are fire-and-forget side channels (never
  // journaled, never in the frozen context): a dropped one only lags a frame of chrome — an
  // unhandled rejection would otherwise take down the agent process, so each swallows its own.
  const emitters: PiConnEmitters = {
    move: (call, nowMs) => emitMove(conn, call, nowMs),
    usage: (usage, nowMs) => {
      void emitMove(conn, { method: "reportUsage", params: usage }, nowMs).catch(() => {});
    },
    trace: (text, nowMs) => {
      void emitTrace(conn, text, nowMs).catch(() => {});
    },
    text: (text, nowMs) => {
      void emitText(conn, text, nowMs).catch(() => {});
    },
    toolActivity: (op, nowMs) => {
      void emitToolActivity(conn, op, nowMs).catch(() => {});
    },
  };
  const agent = await createPiAgent({
    config: provider,
    dataDir: config.dataDir,
    profileSnapshot,
    emitters,
  });
  return { port: agent, dispose: () => agent.dispose() };
}

// Run the agent against a live daemon until the wake loop is stopped (the process exits when
// tuitord kills it, or when its stop flag is set). ONE path for both adapters (ADR-0002,
// ADR-0017): connect, build the configured AgentPort, drive it through the one shared wake loop.
// The shared loop owns the per-wake clock (one timestamp per wake, byte-stable replay), the
// connect/subscribe/nextDigest plumbing, and shutdown — the pi port no longer keeps its own loop.
export async function runAgent(env: Record<string, string | undefined>): Promise<void> {
  const config = readConfig(env);
  const conn = await connectAgent(config.socket, config.session);
  const { port, dispose } = await buildPort(env, config, conn);
  let t = 0;
  const clock = () => (t += 1);
  const stop = { stopped: false };
  const shutdown = () => {
    stop.stopped = true;
    // Pi teardown (cancel any pending trace flush, dispose the pi session) before exit — a no-op
    // for the scripted port. Then drop the connection and exit.
    dispose?.();
    disconnectAgent(conn);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await runWakeLoop(conn, port, clock, stop);
}

// How fetchProfileSnapshot reaches Dispatch: a read seam (method + params -> response). The live
// agent connection satisfies it via emitMove; a stub satisfies it in tests, so the snapshot shape is
// unit-testable with no socket. Mirrors the CLI's Caller seam.
export type SnapshotReader = (
  method: string,
  params: Record<string, unknown>,
  nowMs: number,
) => Promise<DispatchResponse>;

// The decay opener's near-term window + cap: a Concept leads the opener only if its most fragile card
// is predicted to drop within DECAY_WINDOW_DAYS, and at most DECAY_MAX of them, so the block stays
// bounded and honest (a fortnight-out card is not "decaying soon").
const DECAY_WINDOW_DAYS = 7;
const DECAY_MAX = 5;

// Fetch the learner-profile snapshot the frozen context is built from, ONCE at session start
// (ADR-0011: the snapshot is frozen for the session — mastery changes arrive as Digest deltas, they
// never edit the cached prefix). Small by construction: the due-review count plus per-Concept
// mastery for the Concepts the due Items touch. Reads only — dueReviews, then mastery per distinct
// Concept — so it spends no tokens and the model reconstructs the live picture as snapshot + deltas.
// A read that refuses or returns nothing degrades to a plain line rather than failing session start.
// Deterministic: Concepts are visited in dueReviews order (de-duped, order-preserving), so the same
// daemon state yields a byte-identical snapshot string (the cached prefix depends on it, ADR-0011).
export async function fetchProfileSnapshot(read: SnapshotReader, nowMs: number): Promise<string> {
  const dueRes = await read("dueReviews", {}, nowMs);
  if (dueRes.result.outcome !== "ok") return "no review history yet";
  const due: Item[] = z.array(ItemSchema).parse(dueRes.result.value ?? []);
  const concepts = [...new Set(due.flatMap((i) => i.conceptLinks))];
  const lines: string[] = [`${due.length} review(s) due`];
  for (const concept of concepts) {
    const mRes = await read("mastery", { concept }, nowMs);
    if (mRes.result.outcome !== "ok") continue;
    const m = mRes.result.value as { mastery?: number; coverage?: number };
    const mastery = m.mastery === undefined ? "unexplored" : m.mastery.toFixed(2);
    lines.push(`${concept}: mastery ${mastery}`);
  }
  // The Subjects the learner is already studying (v0.4; ADR-0022) — so on a fresh Track the tutor can
  // place it under an existing Subject (providing its label reuses it) rather than spawning a stray one.
  // The cross-Track concept detail does NOT live here (it would bloat and stale the frozen prefix); it
  // rides the placeTrack result, append-only, after the Track is placed.
  const subjRes = await read("subjects", {}, nowMs);
  if (subjRes.result.outcome === "ok") {
    const subjects = (subjRes.result.value as { subjects: { id: string; label: string }[] })
      .subjects;
    if (subjects.length > 0) {
      lines.push(
        "Subjects you're studying (place a new Track under one with placeTrack, or name a new one):",
      );
      for (const s of subjects) lines.push(`- ${s.label} (${s.id})`);
    }
  }
  // The Items the learner recently struggled on in this Track (v0.4b; ADR-0018) — graded "again" or
  // "hard", most recent first. The tutor opens by REVISITING one of these (a quick re-check) instead of
  // re-teaching from zero. The agent client injects the session, so params stay empty. Read at session
  // start and ordered by the daemon (recorded_ms DESC), so the block is byte-stable in the frozen prefix
  // (ADR-0011). A refused read or no struggles omits the block — a degrade, never a failed session start.
  const strugRes = await read("recentStruggles", {}, nowMs);
  if (strugRes.result.outcome === "ok") {
    const struggles = (strugRes.result.value as { struggles: { prompt: string; grade: string }[] })
      .struggles;
    if (struggles.length > 0) {
      lines.push("Recently struggled (revisit these, don't re-teach from zero):");
      for (const s of struggles) lines.push(`- ${s.prompt} (graded ${s.grade})`);
    }
  }
  // Decay-aware openers (v0.4 exit #3): the Concepts in this Track whose recall is predicted to fade,
  // soonest first — so the tutor opens by resurfacing what is actually decaying and CITES the real
  // number (retention now, days until it drops below threshold), not vibes. The daemon sorts by
  // soonest drop then concept id ASC and pins every prediction to the wake `nowMs`, and the numbers are
  // formatted at fixed precision here, so the block is byte-stable in the frozen prefix (ADR-0011).
  // Concept ids + numbers only — no taint. WINDOW + CAP: only Concepts whose most fragile card drops
  // within the next week (or is already below) lead the opener, and at most DECAY_MAX of them — so a
  // well-mastered, recently-reviewed Concept (whose card still drops ~stability days out) is NOT framed
  // as "decaying", and the block stays bounded in the frozen prefix like recentStruggles' LIMIT. An
  // empty (or all-far-future) forecast omits the block (a degrade, never a crash).
  const decayRes = await read("decayForecast", {}, nowMs);
  if (decayRes.result.outcome === "ok") {
    const forecast = (
      decayRes.result.value as {
        forecast: { concept: string; retention: number; dropInDays: number }[];
      }
    ).forecast;
    const decaying = forecast.filter((f) => f.dropInDays <= DECAY_WINDOW_DAYS).slice(0, DECAY_MAX);
    if (decaying.length > 0) {
      lines.push("Decaying soon (revisit before they slip; cite the number):");
      for (const f of decaying) {
        lines.push(
          `- ${f.concept}: retention ${Math.round(f.retention * 100)}%, drops below threshold in ${f.dropInDays.toFixed(1)}d`,
        );
      }
    }
  }
  return lines.join("\n");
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

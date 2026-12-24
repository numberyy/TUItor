import { type Subprocess, spawn } from "bun";

// tuitord spawns and supervises the tuitor-agent child for a live session (ADR-0017). The agent is
// spawned BY PATH, never imported: the dependency edge stays one-way (daemon → schemas), and the
// agent is an unprivileged Dispatch client. All durable state lives in the Registrar, so a respawned
// child reconnects, re-subscribes, and the lesson continues from the record.
//
// The supervisor: spawn, restart an UNEXPECTED exit under a small capped backoff, give up loudly
// after a crash-loop ceiling, KILL on stop. Timing rides injected seams (ADR-0010) so tests drive
// backoff with no ambient sleeps and no real process when a stub command stands in for the agent.

const AGENT_ENTRY = new URL("../../agent/src/main.ts", import.meta.url).pathname;

export type AgentBackoff = {
  baseMs: number;
  maxMs: number;
  ceiling: number;
  healthyMs: number;
};

export const AGENT_BACKOFF: AgentBackoff = {
  baseMs: 100,
  maxMs: 5000,
  ceiling: 10,
  healthyMs: 2000,
};

// What the daemon spawns the agent with. `cmd` is injectable so a test stands a trivial,
// token-free process in for the real agent entry (the byte-stable replay seam: the pi agent is
// not part of replay). Production resolves the agent main
// path beside the daemon package and runs it under bun.
export type AgentSpawnConfig = {
  socketPath: string;
  session: string;
  dataDir: string;
  adapter: "model" | "scripted";
  // Defaults to ["bun", <agent main>]. The session/socket/adapter/dataDir ride env, set below.
  cmd?: string[];
  // The scripted adapter's fixture path (zero-token). Unused by the model adapter.
  scriptPath?: string;
  // Non-secret per-session overrides forwarded from the CLI so model/effort changes take effect
  // without restarting tuitord.
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  backoff?: AgentBackoff;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  onGiveUp?: (attempts: number) => void;
  stopGraceMs?: number;
};

export type AgentHandle = {
  pid: () => number | null;
  spawns: () => number;
  gaveUp: () => boolean;
  stop: () => Promise<void>;
};

const STOP_GRACE_MS = 5000;

// The respawn-machinery inputs: the timing seams + the loud crash-loop ceiling reporter.
type SuperviseCommon = {
  backoff?: AgentBackoff;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  onGiveUp?: (attempts: number) => void;
  stopGraceMs?: number;
};

function envFor(config: AgentSpawnConfig): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    TUITOR_AGENT_SOCKET: config.socketPath,
    TUITOR_AGENT_SESSION: config.session,
    TUITOR_AGENT_ADAPTER: config.adapter,
    TUITOR_DATA_DIR: config.dataDir,
  };
  if (config.scriptPath) env.TUITOR_AGENT_SCRIPT = config.scriptPath;
  if (config.provider) env.TUITOR_AGENT_PROVIDER = config.provider;
  if (config.model) env.TUITOR_AGENT_MODEL = config.model;
  if (config.reasoningEffort) env.TUITOR_AGENT_REASONING_EFFORT = config.reasoningEffort;
  return env;
}

// Spawn the per-session agent child and keep it alive (ADR-0017, design §2): the daemon spawns it
// BY PATH so the dependency edge stays one-way (daemon → schemas) and the agent is an unprivileged
// Dispatch client.
export function spawnAgent(config: AgentSpawnConfig): AgentHandle {
  return supervise(config.cmd ?? ["bun", AGENT_ENTRY], envFor(config), config, () =>
    process.stderr.write(
      `tuitor-agent (session ${config.session}) crashed; supervisor giving up\n`,
    ),
  );
}

function supervise(
  cmd: string[],
  env: Record<string, string>,
  common: SuperviseCommon,
  defaultGiveUp: (attempts: number) => void,
): AgentHandle {
  const backoff = common.backoff ?? AGENT_BACKOFF;
  const now = common.now ?? Date.now;
  const delay = common.delay ?? ((ms: number) => Bun.sleep(ms));
  const onGiveUp = common.onGiveUp ?? defaultGiveUp;

  let child: Subprocess | null = null;
  let spawns = 0;
  let stopped = false;
  let gaveUp = false;
  // Consecutive rapid crashes (reset by a child that runs past healthyMs). Drives the backoff.
  let streak = 0;

  const backoffMs = (): number =>
    Math.min(backoff.maxMs, backoff.baseMs * 2 ** Math.max(0, streak - 2));

  const start = (): void => {
    spawns += 1;
    const startedAt = now();
    const proc = spawn({
      cmd,
      env,
      // stderr inherited so a crashing child is never silent; the child talks over the socket,
      // not stdio.
      stdio: ["ignore", "ignore", "inherit"],
    });
    child = proc;
    proc.exited
      .then(async () => {
        if (stopped || child !== proc) return;
        streak = now() - startedAt >= backoff.healthyMs ? 1 : streak + 1;
        if (streak > backoff.ceiling) {
          gaveUp = true;
          child = null;
          onGiveUp(streak);
          return;
        }
        if (streak > 1) await delay(backoffMs());
        if (!stopped && child === proc) start();
      })
      .catch(() => {
        if (!stopped && child === proc) start();
      });
  };

  start();

  return {
    pid: () => child?.pid ?? null,
    spawns: () => spawns,
    gaveUp: () => gaveUp,
    async stop() {
      if (stopped) return;
      stopped = true;
      const proc = child;
      if (!proc) return;
      proc.kill();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), common.stopGraceMs ?? STOP_GRACE_MS);
      });
      const outcome = await Promise.race([proc.exited.then(() => "exited" as const), grace]);
      if (timer) clearTimeout(timer);
      if (outcome === "timeout") {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    },
  };
}

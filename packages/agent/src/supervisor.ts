import { type Subprocess, spawn } from "bun";

// The agent supervisor (ADR-0017): tuitord spawns and supervises tuitor-agent — a child
// process, restarted if it dies while the session is still live. It is spawned by path (like
// the CLI spawns tuitord), so the daemon never imports the agent package: the dependency edge
// stays one-way (agent -> schemas), and the agent is genuinely an unprivileged external client.
//
// Respawn is warm-resume by construction: all durable state lives in the Registrar (and the
// pi session file in step 9), never in the agent process, so a fresh child reconnects, re-
// subscribes, and the session continues from Registrar state — exactly the crash-mid-session
// edge case the integration suite exercises. The supervisor restarts only *unexpected* exits;
// a clean stop (the session ended) is final.

const ENTRYPOINT = new URL("./main.ts", import.meta.url).pathname;
const JUDGE_ENTRYPOINT = new URL("./judge.ts", import.meta.url).pathname;

// How long stop() waits for a SIGTERM'd child to exit before escalating to SIGKILL, so stop()
// can never hang forever on a child that ignores SIGTERM. Overridable per-spawn (stopGraceMs) so
// a test can drive the SIGTERM-ignored → SIGKILL escalation with a short, honest grace instead of
// a real 5s wait; production keeps this default.
const STOP_GRACE_MS = 5000;

// Respawn backoff and crash-loop policy. A child that crashes immediately on every spawn (bad
// socket, missing data dir, corrupt script) must not busy-loop: each consecutive rapid crash
// waits longer (exponential, capped), and after `ceiling` consecutive rapid crashes the
// supervisor gives up loudly rather than spinning forever. A child that stays up past
// `healthyMs` is treated as a real run, resetting the streak — so an ordinary mid-session
// crash respawns promptly.
export type BackoffPolicy = {
  baseMs: number;
  maxMs: number;
  // Consecutive rapid crashes before the supervisor stops trying and surfaces a loud failure.
  ceiling: number;
  // A child that lived at least this long counts as healthy: the crash streak resets to 0.
  healthyMs: number;
};

export const DEFAULT_BACKOFF: BackoffPolicy = {
  baseMs: 100,
  maxMs: 5000,
  ceiling: 10,
  healthyMs: 2000,
};

export type AgentSpawnConfig = {
  socket: string;
  session: string;
  // The scripted adapter's fixture path. Required for the scripted adapter; unused by the model
  // adapter (it reads its provider/model + data dir from the environment instead).
  scriptPath?: string;
  adapter?: "scripted" | "model";
  // Respawn policy. Defaults to DEFAULT_BACKOFF.
  backoff?: BackoffPolicy;
  // Injected timing seams so tests drive backoff without ambient sleeps (ADR-0010): a clock
  // for measuring child lifetime and a delay function for the backoff wait. Both default to
  // wall-clock / real timers in production.
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  // Where the crash-loop ceiling failure is reported. Defaults to process.stderr.
  onGiveUp?: (attempts: number) => void;
  // SIGTERM→SIGKILL grace before stop() escalates. Defaults to STOP_GRACE_MS.
  stopGraceMs?: number;
};

// The judge child's spawn config (v0.2). No session — the judge polls the daemon-wide queue, it is
// not bound to one learner session (it connects, handshakes, drains). Same backoff/timing seams as
// the agent. The adapter is scripted (zero-token test driver) or anthropic (the haiku-class judge).
export type JudgeSpawnConfig = {
  socket: string;
  adapter?: "scripted" | "anthropic";
  // The scripted adapter's fixture path. Required for the scripted adapter; unused by anthropic.
  scriptPath?: string;
  backoff?: BackoffPolicy;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  onGiveUp?: (attempts: number) => void;
  stopGraceMs?: number;
};

// The fields the respawn machinery reads, common to both child kinds — plus a `label` for the
// give-up message (the agent's session id, or "tuitor-judge"). The per-kind entrypoint + env are
// the SuperviseSpec, kept separate so the machinery never branches on child kind.
export type SuperviseConfig = {
  backoff?: BackoffPolicy;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  onGiveUp?: (attempts: number) => void;
  stopGraceMs?: number;
  label: string;
};

export type AgentSupervisorHandle = {
  // The current child's pid (changes across a respawn). Null only between a death and its
  // restart, a window the supervisor closes itself, or after the crash-loop ceiling gives up.
  pid: () => number | null;
  // How many times the child has been (re)spawned — 1 after the first start. Lets a test
  // assert a respawn actually happened.
  spawns: () => number;
  // True once the crash-loop ceiling has been hit and the supervisor has given up. A loud,
  // observable terminal state — the operator already saw the child's stderr and the give-up
  // message; this lets a supervisor owner act on it too.
  gaveUp: () => boolean;
  // Stop supervising and terminate the current child. Idempotent; after this an unexpected
  // child exit is NOT restarted (the session is over).
  stop: () => Promise<void>;
};

function envFor(config: AgentSpawnConfig): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    TUITOR_AGENT_SOCKET: config.socket,
    TUITOR_AGENT_SESSION: config.session,
    TUITOR_AGENT_ADAPTER: config.adapter ?? "scripted",
  };
  // The script path is the scripted adapter's only extra input; the model adapter reads its config from the
  // ambient environment (provider/model/key, TUITOR_DATA_DIR), already inherited above.
  if (config.scriptPath) env.TUITOR_AGENT_SCRIPT = config.scriptPath;
  return env;
}

// What a supervised child needs that differs by child kind: the entrypoint script to spawn and the
// environment to spawn it with. The backoff/respawn machinery below is identical for the agent and
// the judge (ADR-0017: same supervisor machinery), so only these two vary — no process framework,
// just a parameterized entrypoint + env (the minimal generalization the brief asks for). Exported
// alongside supervise() so the SIGTERM→SIGKILL escalation can be driven against a trap-script
// entrypoint that ignores SIGTERM (the one thing the agent/judge entrypoints can't do on demand).
export type SuperviseSpec = {
  entrypoint: string;
  env: Record<string, string>;
};

// Spawn the agent child and keep it alive: if it exits while we are still supervising, restart
// it under a bounded exponential backoff. A child that crashes on startup every time backs off
// (so it never busy-loops the CPU or spawns processes unboundedly) and, after a ceiling of
// consecutive rapid crashes, the supervisor gives up loudly. The child's stderr is passed
// through to the operator so a crash is never silent. Timing rides injected seams (ADR-0010)
// so tests drive backoff with no ambient sleeps.
export function superviseAgent(config: AgentSpawnConfig): AgentSupervisorHandle {
  return supervise(
    { ...config, label: `tuitor-agent (session ${config.session})` },
    { entrypoint: ENTRYPOINT, env: envFor(config) },
  );
}

// Supervise the tuitor-judge child (v0.2; prerequisites §3): the SAME machinery as the agent, only
// the entrypoint + env differ. tuitord spawns this ONLY when a judge is configured (a key is
// present) — a keyless deployment never spawns it and every explain-back defers to the learner.
export function superviseJudge(config: JudgeSpawnConfig): AgentSupervisorHandle {
  return supervise(
    { ...config, label: "tuitor-judge" },
    { entrypoint: JUDGE_ENTRYPOINT, env: judgeEnvFor(config) },
  );
}

function judgeEnvFor(config: JudgeSpawnConfig): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    TUITOR_JUDGE_SOCKET: config.socket,
    TUITOR_JUDGE_ADAPTER: config.adapter ?? "anthropic",
  };
  // The script path is the scripted adapter's only extra input; the anthropic adapter reads its
  // provider/model/key from the ambient environment (already inherited above).
  if (config.scriptPath) env.TUITOR_JUDGE_SCRIPT = config.scriptPath;
  return env;
}

export function supervise(config: SuperviseConfig, spec: SuperviseSpec): AgentSupervisorHandle {
  const backoff = config.backoff ?? DEFAULT_BACKOFF;
  const now = config.now ?? Date.now;
  const delay = config.delay ?? ((ms: number) => Bun.sleep(ms));
  const onGiveUp =
    config.onGiveUp ??
    ((attempts: number) => {
      process.stderr.write(
        `${config.label} crashed ${attempts} times in a row; supervisor giving up\n`,
      );
    });

  let child: Subprocess | null = null;
  let spawns = 0;
  let stopped = false;
  let gaveUp = false;
  // Consecutive rapid crashes (reset by a child that runs past healthyMs). Drives the backoff.
  let streak = 0;

  // streak 1 (first rapid crash) respawns with no delay; streak 2 waits baseMs, then doubles.
  const backoffMs = (): number =>
    Math.min(backoff.maxMs, backoff.baseMs * 2 ** Math.max(0, streak - 2));

  const start = (): void => {
    spawns += 1;
    const startedAt = now();
    const proc = spawn({
      cmd: ["bun", spec.entrypoint],
      env: spec.env,
      // stderr inherited so a crashing child's diagnostics reach the operator — a wedged
      // respawn loop is never silent. stdin/stdout stay ignored (the child talks over the
      // socket, not stdio).
      stdio: ["ignore", "ignore", "inherit"],
    });
    child = proc;
    // Restart on unexpected death. A clean stop sets `stopped` before killing, so the session's
    // intended end is final; any other exit while live is a crash we recover from. The .then is
    // chained with a .catch so a rejected `exited` can never become an unhandled rejection.
    proc.exited
      .then(async () => {
        if (stopped || child !== proc) return;
        // A child that lived past healthyMs was a real run, not a crash loop: reset the streak.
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
        // `exited` itself rejecting is not expected, but never let it escape as an unhandled
        // rejection — treat it as a crash and retry on the next tick under the same policy.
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
      // Escalate to SIGKILL if the child ignores SIGTERM, so stop() can never hang forever on
      // a wedged child. Race the graceful exit against a grace timeout; a graceful exit clears
      // the timer so no stray timeout lingers on the event loop.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), config.stopGraceMs ?? STOP_GRACE_MS);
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

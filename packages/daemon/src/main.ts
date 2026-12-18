import type { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "bun";
import { archiveOldGeneration, openDb } from "./db";
import { Dispatch } from "./dispatch";
import { type DaemonPaths, resolvePaths } from "./paths";
import { startServer } from "./server";

// The tuitord entrypoint: own the SQLite store, bring up the socket front, and run the
// process lifecycle. A daemon is a server (server.ts) plus three pieces of housekeeping the
// server has no business knowing about — stale-socket recovery, a pid file for readiness,
// and a clean SIGTERM/SIGINT shutdown that checkpoints WAL. They live here.
//
// Two CLIs may auto-spawn at once; both racing `bun:listen` on the same path is resolved by
// the kernel — exactly one bind succeeds, the loser's listen throws EADDRINUSE, it backs off
// and connects to the winner. So a failed bind is a normal outcome, not an error: we probe
// for a live daemon first, clean a stale socket if the probe fails, then bind.

export type DaemonRunHandle = {
  paths: DaemonPaths;
  stop: () => Promise<void>;
};

// Is a daemon already serving this socket? A live socket answers a connect; a stale one
// (left by a crashed daemon) refuses with ENOENT/ECONNREFUSED. We only connect-probe, never
// handshake here — readiness is "the socket accepts a connection".
export async function probeLive(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  try {
    const sock = await connect({
      unix: socketPath,
      socket: { data() {}, open() {}, close() {}, error() {} },
    });
    sock.end();
    return true;
  } catch {
    return false;
  }
}

// Is the socket DEAD? A single connect probe can false-negative under load — a live daemon busy
// accepting other connections can momentarily refuse, and treating that as "dead" would unlink a
// LIVE socket and orphan the daemon behind it (the double-bind leak, ORCH-1). So we declare a
// socket stale only after several probes all fail with a short backoff between them: a single
// transient miss never triggers an unlink, while a truly crashed daemon (which can never answer)
// still falls through after the retries. Confirmed-dead is the only thing that licenses rmSync.
async function confirmedDead(socketPath: string, attempts = 3, backoffMs = 25): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (await probeLive(socketPath)) return false;
    if (i < attempts - 1) await Bun.sleep(backoffMs);
  }
  return true;
}

// Start a daemon in-process (the entrypoint calls this; tests call it directly with a temp
// dir via env). Returns once the socket is bound and the pid file written — that file IS the
// readiness signal a spawning CLI waits on.
export async function runDaemon(
  env: Record<string, string | undefined> = process.env,
): Promise<DaemonRunHandle> {
  const paths = resolvePaths(env);
  mkdirSync(paths.dataDir, { recursive: true });
  mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });

  // Stale-socket recovery, serialized by an exclusive lock so two racing daemons cannot both
  // decide a socket is stale and rmSync it — which could delete a winner's *live* socket node
  // (the TOCTOU: probeLive returns false in the gap before the winner is accepting, the loser
  // unlinks the winner's socket, then binds its own; clients then split across two daemons).
  // Holding the O_EXCL lock across probe→unlink→bind makes that window single-threaded: only
  // one daemon at a time runs the recovery, so the loser sees the winner's socket as live and
  // refuses cleanly. The lock is released once we are bound (the live socket is the marker
  // thereafter).
  await acquireStartupLock(paths);
  let server: ReturnType<typeof startServer>;
  let db: Database;
  let dispatch: Dispatch;
  try {
    // If a socket file exists but no daemon answers it, the previous daemon crashed without
    // cleanup. Remove it so our bind succeeds — but ONLY once the socket is confirmed dead by
    // repeated probes (a single transient connect failure under load must never unlink a LIVE
    // socket and orphan its daemon, ORCH-1). If one IS live, refuse to double-bind — the caller
    // should have connected instead.
    if (existsSync(paths.socketPath)) {
      // A live pid is the most reliable liveness signal — more so than a socket probe under load.
      // If the pid file names a live daemon, the socket is NOT stale: refuse rather than unlink it
      // (a racing loser must never unlink the winner's live socket, ORCH-1). Only when no live pid
      // claims it AND repeated probes all fail is the socket confirmed dead and safe to remove.
      const priorPid = readPid(paths.pidPath);
      if (priorPid !== null && priorPid !== process.pid && pidAlive(priorPid)) {
        throw new Error(`a tuitord (pid ${priorPid}) is already serving ${paths.socketPath}`);
      }
      if (!(await confirmedDead(paths.socketPath))) {
        throw new Error(`a tuitord is already serving ${paths.socketPath}`);
      }
      rmSync(paths.socketPath);
    }
    // Under the startup lock with no other daemon serving, so nothing has the old file open.
    archiveOldGeneration(paths.dbPath);
    db = openDb(paths.dbPath);
    // The agent-spawn seam (ADR-0017, design §2): the daemon's own socket + data dir, so a
    // startAgent call spawns the per-session agent child that connects back over this socket and
    // reads OAuth creds from <dataDir>/auth.json. Production uses the default supervisor; a test
    // daemon can inject a stub spawn, but the real entrypoint never does.
    dispatch = new Dispatch(db, { socketPath: paths.socketPath, dataDir: paths.dataDir });
    // Bind FIRST, then claim the pid file — the bound socket is the real readiness marker, and we
    // only reach here holding the startup lock with the socket confirmed absent/dead, so this
    // process is the one true binder. Refuse to clobber a still-live daemon's pid file (defence in
    // depth: it should already be ours or stale, but a stale-but-live pid must never be overwritten).
    server = startServer(dispatch, paths.socketPath, paths.runtimeDir);
    const priorPid = readPid(paths.pidPath);
    if (priorPid !== null && priorPid !== process.pid && pidAlive(priorPid)) {
      throw new Error(`tuitord pid file at ${paths.pidPath} names a live daemon (pid ${priorPid})`);
    }
    writeFileSync(paths.pidPath, String(process.pid), { mode: 0o600 });
  } finally {
    releaseStartupLock(paths);
  }

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await server.stop();
    // KILL every live agent child before tearing down so no agent outlives the daemon (ADR-0017).
    await dispatch.stopAllAgents();
    // Tear down the run_code sandbox worker (v0.2) before the DB so no live worker outlives the
    // daemon. Idempotent and safe if the sandbox never spawned a worker.
    dispatch.disposeSandbox();
    checkpointWal(db);
    db.close();
    try {
      rmSync(paths.pidPath);
    } catch {
      // pid file already gone — nothing to undo.
    }
  };

  return { paths, stop };
}

// The startup lock path lives beside the socket in the 0700 runtime dir.
function lockPathOf(paths: DaemonPaths): string {
  return `${paths.socketPath}.lock`;
}

// Acquire the exclusive startup lock (O_EXCL create). If it is already held, a daemon is
// mid-startup OR a previous one crashed holding it. We break a *stale* lock — one whose
// recorded pid is no longer alive — and retry; a live holder means we back off and let the
// winner finish (the caller then connects to it). Bounded retry so a wedged lock never hangs
// startup forever.
async function acquireStartupLock(paths: DaemonPaths): Promise<void> {
  const lockPath = lockPathOf(paths);
  for (let i = 0; i < 200; i++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // Held. If the holder is dead (stale lock from a crash), break it and retry immediately.
      if (!lockHolderAlive(lockPath)) {
        try {
          rmSync(lockPath);
        } catch {
          // Another daemon broke it first — fall through to retry.
        }
        continue;
      }
      await Bun.sleep(25);
    }
  }
  throw new Error(`could not acquire tuitord startup lock at ${lockPath}`);
}

function lockHolderAlive(lockPath: string): boolean {
  try {
    const pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
    if (!Number.isFinite(pid)) return false;
    return pidAlive(pid);
  } catch {
    return false;
  }
}

// Is `pid` a live process? signal 0 probes liveness without delivering a signal: it throws ESRCH
// when the pid is gone, EPERM when it exists but we may not signal it (still alive).
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function releaseStartupLock(paths: DaemonPaths): void {
  try {
    rmSync(lockPathOf(paths));
  } catch {
    // Already removed (e.g. a stale-lock breaker) — nothing to undo.
  }
}

// WAL checkpoint at clean shutdown: fold the write-ahead log back into the main DB file so a
// fresh open sees every committed write without replaying the WAL. No-op on :memory: and on
// a DB never put into WAL mode (the tests' temp DBs are real files, so they exercise it).
function checkpointWal(db: Database): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // Not in WAL mode (or already closed): the checkpoint has nothing to do.
  }
}

// Await stop() and always terminate, surfacing a shutdown failure loudly. A rejected stop()
// (e.g. db.close throwing on a wedged DB) must never leave the process hung on an unhandled
// rejection: it exits nonzero with the reason on stderr. The exit/stderr seams are injected so
// the behavior is testable without spawning a process.
export async function shutdownDaemon(
  stop: () => Promise<void>,
  exit: (code: number) => void = process.exit,
  errOut: (line: string) => void = (line) => process.stderr.write(line),
): Promise<void> {
  try {
    await stop();
    exit(0);
  } catch (err) {
    errOut(`tuitord shutdown failed: ${(err as Error).message}\n`);
    exit(1);
  }
}

// The CLI process entrypoint. Run the daemon, then wire SIGTERM/SIGINT to a clean shutdown
// and idle until one arrives. Importing this module never starts a daemon — only running it
// as the program does (mirrors `if __name__ == "__main__"`).
if (import.meta.main) {
  // A start failure is one line on stderr, which the spawning CLI shows to the learner.
  const handle = await runDaemon().catch((err: Error) => {
    process.stderr.write(`tuitord did not start: ${err.message}\n`);
    process.exit(1);
  });
  const shutdown = () => {
    void shutdownDaemon(handle.stop);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // Keep the event loop alive; the listener already refs the process, but be explicit.
  setInterval(() => {}, 1 << 30);
}

// Read the pid a running daemon recorded, or null if none. Used by the CLI to report status
// and by tests to assert a single daemon won an auto-spawn race.
export function readPid(pidPath: string): number | null {
  try {
    const raw = readFileSync(pidPath, "utf8").trim();
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

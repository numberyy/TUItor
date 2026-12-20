import { existsSync, readFileSync, rmSync } from "node:fs";
import { readPid, resolvePaths } from "@tuitor/daemon/paths";

// `tuitor stop`: stop the tuitord bound to the active data dir (TUITOR_DATA_DIR, else the default
// ~/.local/share/tuitor). The daemon persists for reuse, so a session pointed at a throwaway dir
// leaves one running — this is how you reclaim it (e.g. after dogfooding under a /tmp dir). Idempotent:
// no daemon → a clean report; a stale pid file → swept; never an error. SIGTERM lets the daemon's own
// handler checkpoint the WAL and reap its agent children (ADR-0017); only an unresponsive daemon is
// forced. Pid-file based (portable): each data dir's daemon records itself in run/tuitord.pid.

const out = (s: string) => process.stdout.write(s);

export async function runStop(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const { dataDir, pidPath, socketPath } = resolvePaths(env);
  const pid = readPid(pidPath);
  if (pid === null) {
    out(`No tuitord running for ${dataDir}.\n`);
    return;
  }
  if (!pidAlive(pid)) {
    sweep(pidPath, socketPath);
    out(`Cleared a stale pid file for ${dataDir} (no daemon was running).\n`);
    return;
  }
  // Defense against pid reuse: a daemon that died uncleanly leaves a pid file the OS may have since
  // handed to an unrelated process. On Linux we verify the cmdline before signalling; never nuke an
  // innocent process that inherited the number.
  if (looksLikeTuitord(pid) === false) {
    sweep(pidPath, socketPath);
    out(`Cleared a stale pid file for ${dataDir} (pid ${pid} is not a tuitord).\n`);
    return;
  }
  process.kill(pid, "SIGTERM");
  if (await waitForExit(pid, 5000)) {
    // The clean handler removes its own pid file; sweep the socket too so no stale node is left.
    sweep(pidPath, socketPath);
    out(`Stopped tuitord (pid ${pid}) for ${dataDir}.\n`);
    return;
  }
  // Unresponsive to SIGTERM (wedged) — force it, then clear what the clean path would have.
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone between the wait and here.
  }
  await waitForExit(pid, 2000);
  sweep(pidPath, socketPath);
  out(`Force-stopped an unresponsive tuitord (pid ${pid}) for ${dataDir}.\n`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Best-effort identity check via /proc (Linux). undefined where /proc is unavailable (e.g. macOS),
// in which case the caller trusts the pid file it wrote itself.
function looksLikeTuitord(pid: number): boolean | undefined {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return cmdline.includes("daemon/src/main.ts") || cmdline.includes("tuitord");
  } catch {
    return undefined;
  }
}

function sweep(pidPath: string, socketPath: string): void {
  for (const p of [pidPath, socketPath]) {
    try {
      if (existsSync(p)) rmSync(p);
    } catch {
      // Best-effort: a leftover file is harmless (the daemon clears a stale socket on its next start).
    }
  }
}

async function waitForExit(pid: number, ms: number): Promise<boolean> {
  for (let i = 0; i < Math.ceil(ms / 25); i++) {
    if (!pidAlive(pid)) return true;
    await Bun.sleep(25);
  }
  return !pidAlive(pid);
}

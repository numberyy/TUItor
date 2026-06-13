import { readdirSync, readFileSync } from "node:fs";

// Find every tuitord process bound to a given test data dir, by reading each process's environ
// for TUITOR_DATA_DIR (the env each spawned daemon inherits). The pid file names at most ONE
// daemon, so a leak of a second binder (the double-bind orphan, ORCH-1) is invisible to a
// pid-file-only teardown — this scans all daemons so a test can both assert the count and reap
// them. Linux-only (/proc), which is where the suite runs. Best-effort: a pid that exits mid-scan
// is simply skipped.
export function daemonsForDataDir(dir: string): number[] {
  const self = process.pid;
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    const pid = Number.parseInt(entry, 10);
    if (!Number.isInteger(pid) || pid === self) continue;
    try {
      const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
      if (!environ.split("\0").includes(`TUITOR_DATA_DIR=${dir}`)) continue;
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (cmdline.includes("daemon/src/main.ts")) pids.push(pid);
    } catch {
      // The process exited between readdir and read, or we may not read its environ — skip it.
    }
  }
  return pids;
}

// Reap every daemon bound to `dir` with SIGTERM and wait for them to exit. Used in teardown so no
// orphan survives a test, even one the pid file never named (the double-bind leak).
export async function reapDaemonsForDataDir(dir: string): Promise<void> {
  for (const pid of daemonsForDataDir(dir)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  for (let i = 0; i < 200 && daemonsForDataDir(dir).length > 0; i++) await Bun.sleep(25);
}

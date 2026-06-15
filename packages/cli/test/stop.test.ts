import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeLive, readPid, resolvePaths } from "@tuitor/daemon";
import { connectOrSpawn, disconnect } from "../src/client";
import { runStop } from "../src/stop";
import { daemonsForDataDir, reapDaemonsForDataDir } from "./daemon-reap";

// `tuitor stop` against a real detached tuitord and against fabricated pid files. A throwaway data
// dir per test (TUITOR_DATA_DIR) so nothing touches the user's store; teardown reaps every daemon
// bound to it. The command is idempotent — no daemon / a stale pid / a reused pid all report cleanly
// and never error, and never signal a process that is not actually the daemon.

let dir: string;
let env: Record<string, string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-stop-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
});

afterEach(async () => {
  await reapDaemonsForDataDir(dir);
  rmSync(dir, { recursive: true, force: true });
}, 15_000);

async function capture(action: () => Promise<void>): Promise<string> {
  const printed: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout.write as unknown) = (s: string | Uint8Array) => {
    printed.push(String(s));
    return true;
  };
  try {
    await action();
  } finally {
    process.stdout.write = orig;
  }
  return printed.join("");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Write a pid file naming `pid` in the data dir's runtime dir (what a running daemon records).
function writePidFile(pid: number): string {
  const { runtimeDir, pidPath } = resolvePaths(env);
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(pidPath, String(pid));
  return pidPath;
}

describe("tuitor stop", () => {
  test("no daemon running → a clean report, no error", async () => {
    const out = await capture(() => runStop(env));
    expect(out).toContain("No tuitord running");
  });

  test("a stale pid file (no live process) is cleared", async () => {
    // A freshly-exited child gives a pid that is reliably dead.
    const proc = Bun.spawn(["sleep", "60"]);
    const deadPid = proc.pid;
    proc.kill();
    await proc.exited;
    const pidPath = writePidFile(deadPid);

    const out = await capture(() => runStop(env));
    expect(out).toContain("stale pid file");
    expect(existsSync(pidPath)).toBe(false);
  });

  test("a reused pid (live, but not a tuitord) is never signalled — the pid file is cleared", async () => {
    // The defense only verifies identity where /proc is available (Linux, where the suite runs);
    // elsewhere the command trusts the pid file it wrote, so this assertion is Linux-scoped.
    if (!existsSync("/proc/self")) return;
    const innocent = Bun.spawn(["sleep", "60"]);
    const pidPath = writePidFile(innocent.pid);
    try {
      const out = await capture(() => runStop(env));
      expect(out).toContain("not a tuitord");
      expect(alive(innocent.pid)).toBe(true); // we did NOT kill the innocent process
      expect(existsSync(pidPath)).toBe(false);
    } finally {
      innocent.kill();
      await innocent.exited;
    }
  });

  test("stops a real running daemon and clears its pid + socket", async () => {
    const { socketPath, pidPath } = resolvePaths(env);
    const conn = await connectOrSpawn(env); // spawns a real detached tuitord
    disconnect(conn);
    const pid = readPid(pidPath);
    expect(pid).not.toBeNull();
    expect(await probeLive(socketPath)).toBe(true);

    const out = await capture(() => runStop(env));
    expect(out).toContain("Stopped tuitord");
    expect(await probeLive(socketPath)).toBe(false);
    expect(daemonsForDataDir(dir)).toHaveLength(0);
    expect(existsSync(pidPath)).toBe(false);

    // Idempotent: a second stop reports cleanly, not an error.
    const again = await capture(() => runStop(env));
    expect(again).toContain("No tuitord running");
  }, 30_000);
});

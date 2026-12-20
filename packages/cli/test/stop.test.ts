import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "@tuitor/daemon";
import { runStop } from "../src/stop";

// `tuitor stop` against a fabricated pid file, in a throwaway data dir (TUITOR_DATA_DIR) so nothing
// touches the user's store. A pid that another program uses now is never signalled.

let dir: string;
let env: Record<string, string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-stop-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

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
});

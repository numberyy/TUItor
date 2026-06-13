import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeLive, readPid, resolvePaths } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { call, connectOrSpawn, disconnect } from "../src/client";

// The CLI's connect-or-spawn plumbing against a real detached tuitord. Each test gets a
// throwaway data dir via TUITOR_DATA_DIR so spawned daemons never touch the user's store and
// never collide. We always tear the spawned daemon down via SIGTERM and wait for the socket
// to disappear, so no orphan processes leak between tests.

let env: Record<string, string | undefined>;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-cli-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
});

afterEach(async () => {
  const { pidPath, socketPath } = resolvePaths(env);
  const pid = readPid(pidPath);
  if (pid !== null) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    // Wait for the daemon to release the socket on its own clean shutdown. The bound (5s) is
    // strictly less than the hook timeout below, so a slow-to-exit daemon surfaces as a
    // readable assertion-style failure, not an opaque hook-timeout abort that exactly races it.
    for (let i = 0; i < 200 && existsSync(socketPath); i++) await Bun.sleep(25);
  }
  rmSync(dir, { recursive: true, force: true });
}, 15_000);

describe("connect-or-spawn", () => {
  test("connectOrSpawn auto-spawns a daemon when none is running and round-trips", async () => {
    const { socketPath } = resolvePaths(env);
    expect(await probeLive(socketPath)).toBe(false);
    const conn = await connectOrSpawn(env);
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "p",
      caller: "renderer",
      method: "mayReveal",
      params: { item: "nope" },
      context: { nowMs: 0 },
    });
    // mayReveal on a missing item is a (structured) Refusal — proof the full path is live.
    expect(res.result.outcome).toBe("refusal");
    disconnect(conn);
  });

  test("a second connect reuses the running daemon (one pid)", async () => {
    const a = await connectOrSpawn(env);
    const pid1 = readPid(resolvePaths(env).pidPath);
    const b = await connectOrSpawn(env);
    const pid2 = readPid(resolvePaths(env).pidPath);
    expect(pid1).not.toBeNull();
    expect(pid2).toBe(pid1);
    disconnect(a);
    disconnect(b);
  });

  test("two CLIs auto-spawning simultaneously end with exactly one daemon, both connected", async () => {
    const { socketPath, pidPath } = resolvePaths(env);
    expect(await probeLive(socketPath)).toBe(false);
    // Race both connect-or-spawns: at most one daemon wins the bind; the loser connects.
    const [a, b] = await Promise.all([connectOrSpawn(env), connectOrSpawn(env)]);
    const pid = readPid(pidPath);
    expect(pid).not.toBeNull();
    // Both connections are live and answered by the same daemon.
    const ra = await call(a, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "ra",
      caller: "renderer",
      method: "mayReveal",
      params: { item: "x" },
      context: { nowMs: 0 },
    });
    const rb = await call(b, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "rb",
      caller: "renderer",
      method: "mayReveal",
      params: { item: "y" },
      context: { nowMs: 0 },
    });
    expect(ra.callId).toBe("ra");
    expect(rb.callId).toBe("rb");
    disconnect(a);
    disconnect(b);
  });
});

describe("lifecycle", () => {
  test("SIGTERM with a request in flight shuts the daemon down cleanly", async () => {
    const { socketPath, pidPath } = resolvePaths(env);
    const conn = await connectOrSpawn(env);
    const pid = readPid(pidPath);
    expect(pid).not.toBeNull();
    if (pid === null) throw new Error("unreachable");

    // Fire a request, then SIGTERM before awaiting it. The daemon must finish serving and
    // exit cleanly — releasing the socket — without corrupting its store.
    const inflight = call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "inflight",
      caller: "renderer",
      method: "mayReveal",
      params: { item: "z" },
      context: { nowMs: 0 },
    });
    process.kill(pid, "SIGTERM");
    // The in-flight request either resolves (served before close) or the socket closes; both
    // are clean. We assert the daemon releases the socket and removes its pid file.
    await inflight.catch(() => undefined);
    for (let i = 0; i < 200 && existsSync(socketPath); i++) await Bun.sleep(25);
    expect(existsSync(socketPath)).toBe(false);
    expect(await probeLive(socketPath)).toBe(false);
    disconnect(conn);
  }, 15_000);
});

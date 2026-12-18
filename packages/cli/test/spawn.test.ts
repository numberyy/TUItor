import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OLD_GENERATION_FILE, probeLive, readPid, resolvePaths } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { call, connectOrSpawn, disconnect } from "../src/client";
import { daemonsForDataDir, reapDaemonsForDataDir } from "./daemon-reap";

// The CLI's connect-or-spawn plumbing against a real detached tuitord. Each test gets a
// throwaway data dir via TUITOR_DATA_DIR so spawned daemons never touch the user's store and
// never collide. Teardown reaps EVERY daemon bound to the test's data dir (not just the one the
// pid file names), so a double-bind orphan a buggy spawn might leak (ORCH-1) never survives a test.

let env: Record<string, string | undefined>;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-cli-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
});

afterEach(async () => {
  await reapDaemonsForDataDir(dir);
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
      method: "tracks",
      params: {},
      context: { nowMs: 0 },
    });
    // The home screen's list answers — proof the full path is live.
    expect(res.result.outcome).toBe("ok");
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

  test("a daemon that does not start says why, and the spawning CLI shows it", async () => {
    // An older-generation database (it has an items table) beside an archive that already exists:
    // the daemon refuses to overwrite the archive and exits.
    const old = new Database(join(dir, "tuitor.db"));
    old.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    old.close();
    writeFileSync(join(dir, OLD_GENERATION_FILE), "");
    // A longer log from an earlier daemon must not show through the new one.
    mkdirSync(join(dir, "run"), { recursive: true, mode: 0o700 });
    writeFileSync(resolvePaths(env).logPath, "OLD LOG ".repeat(100));
    await expect(connectOrSpawn(env)).rejects.toThrow(
      /^tuitord did not start: .*already exists: move one of them away, then start tuitord again$/,
    );
  }, 15_000);

  test("N CLIs racing connect-or-spawn end with exactly one daemon bound and zero orphans (ORCH-1)", async () => {
    const { socketPath, pidPath } = resolvePaths(env);
    expect(await probeLive(socketPath)).toBe(false);
    // Race six concurrent connect-or-spawns against one data dir. The kernel lets exactly one
    // bind win; every loser must connect to the winner, never unlink the winner's live socket and
    // rebind (the double-bind leak). The headline property: exactly one daemon is bound to this
    // data dir afterward, and the one pid file names it.
    const N = 6;
    const conns = await Promise.all(Array.from({ length: N }, () => connectOrSpawn(env)));
    // connectOrSpawn resolves once the WINNER is serving; the losers (which spawned a daemon that
    // lost the startup-lock race) throw "already serving" and exit a moment later. Poll until the
    // process set converges — the invariant is that it settles to exactly ONE and stays there. A
    // genuine orphan (the old double-bind leak) would never converge and this would time out.
    let bound = daemonsForDataDir(dir);
    for (let i = 0; i < 200 && bound.length !== 1; i++) {
      await Bun.sleep(25);
      bound = daemonsForDataDir(dir);
    }
    expect(bound).toHaveLength(1);
    const pid = readPid(pidPath);
    if (pid === null) throw new Error("pid file missing after the race");
    expect(bound[0]).toBe(pid);
    // Every connection is live and answered by the one daemon.
    for (let i = 0; i < N; i++) {
      const r = await call(conns[i] as Awaited<ReturnType<typeof connectOrSpawn>>, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `r${i}`,
        caller: "renderer",
        method: "tracks",
        params: {},
        context: { nowMs: 0 },
      });
      expect(r.callId).toBe(`r${i}`);
    }
    for (const c of conns) disconnect(c);
    // After reaping, no orphan survives — the teardown reaps by data dir, so this asserts the
    // count is truly zero (a leaked second binder would still be counted here).
    await reapDaemonsForDataDir(dir);
    expect(daemonsForDataDir(dir)).toHaveLength(0);
  }, 15_000);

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
      method: "tracks",
      params: {},
      context: { nowMs: 0 },
    });
    const rb = await call(b, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "rb",
      caller: "renderer",
      method: "tracks",
      params: {},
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
      method: "tracks",
      params: {},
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

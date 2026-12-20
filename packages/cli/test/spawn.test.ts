import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeLive, readPid, resolvePaths } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { call, connectOrSpawn, disconnect } from "../src/client";
import { daemonsForDataDir, reapDaemonsForDataDir } from "./daemon-reap";

// The race of many commands that start tuitord at the same time, against real detached daemons: the
// data has one owner. A throwaway data dir via TUITOR_DATA_DIR so spawned daemons never touch the
// user's store. Teardown reaps EVERY daemon bound to the data dir (not just the one the pid file
// names), so a double-bind orphan a buggy spawn might leak (ORCH-1) never survives the test.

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
});

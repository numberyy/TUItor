import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { type DaemonRunHandle, runDaemon, shutdownDaemon } from "../src/main";
import { tempEnv } from "./server-helpers";

// Clean shutdown: stop() removes the socket and the pid file, and a stop that fails still exits.

let env: Record<string, string | undefined>;
let dir: string;
let daemon: DaemonRunHandle;

beforeEach(async () => {
  const t = tempEnv();
  env = t.env;
  dir = t.dir;
  daemon = await runDaemon(env);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("clean shutdown", () => {
  test("stop() removes the socket and pid file", async () => {
    expect(existsSync(daemon.paths.socketPath)).toBe(true);
    expect(existsSync(daemon.paths.pidPath)).toBe(true);
    await daemon.stop();
    expect(existsSync(daemon.paths.socketPath)).toBe(false);
    expect(existsSync(daemon.paths.pidPath)).toBe(false);
  });
});

describe("shutdownDaemon always terminates", () => {
  test("a rejected stop() still exits — nonzero, with the reason on stderr", async () => {
    // The dropped-promise bug: the SIGTERM handler did handle.stop().then(exit) with no
    // rejection branch, so a stop() that threw (e.g. db.close on a wedged DB) left the process
    // hung. shutdownDaemon must always reach exit, nonzero, and report the cause.
    await daemon.stop(); // the beforeEach daemon is unused by this pure-logic test
    let code: number | undefined;
    let err = "";
    await shutdownDaemon(
      () => Promise.reject(new Error("db is wedged")),
      (c) => {
        code = c;
      },
      (line) => {
        err += line;
      },
    );
    expect(code).toBe(1);
    expect(err).toContain("tuitord shutdown failed");
    expect(err).toContain("db is wedged");
  });
});

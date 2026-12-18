import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { HandshakeReply, PROTOCOL_VERSION } from "@tuitor/schemas";
import { openDb } from "../src/db";
import { type DaemonRunHandle, runDaemon, shutdownDaemon } from "../src/main";
import { type RawClient, rawConnect, socketPathOf, tempEnv } from "./server-helpers";

// Clean shutdown: a stop() closes the socket, checkpoints WAL, and removes the pid file, and
// the store it leaves behind reopens intact (the WAL was folded in). The socket front tests
// cover the wire; this covers the process lifecycle around the store.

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

async function handshaken(): Promise<RawClient> {
  const c = await rawConnect(socketPathOf(env));
  c.send({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
  const reply = HandshakeReply.parse(await c.next());
  expect(reply.kind).toBe("welcome");
  return c;
}

describe("clean shutdown", () => {
  test("stop() removes the socket and pid file", async () => {
    expect(existsSync(daemon.paths.socketPath)).toBe(true);
    expect(existsSync(daemon.paths.pidPath)).toBe(true);
    await daemon.stop();
    expect(existsSync(daemon.paths.socketPath)).toBe(false);
    expect(existsSync(daemon.paths.pidPath)).toBe(false);
  });

  test("stop() is idempotent", async () => {
    await daemon.stop();
    await daemon.stop(); // no throw
  });

  test("committed writes survive shutdown: the store reopens intact after WAL checkpoint", async () => {
    // Write a Track through the live socket, shut down cleanly (checkpointing WAL), then open
    // the on-disk DB fresh and assert the row is there.
    const c = await handshaken();
    const S = "live";
    const reply = c.next();
    c.send({
      protocolVersion: PROTOCOL_VERSION,
      callId: "w",
      caller: "agent",
      method: "learnTrack",
      params: { track: "trk-1", topic: "Rust", session: S },
      context: { nowMs: 1000, session: S },
    });
    await reply;
    c.close();
    await daemon.stop();

    const db = openDb(daemon.paths.dbPath);
    const row = db.query<{ id: string; topic: string }, []>("SELECT id, topic FROM tracks").all();
    db.close();
    expect(row).toEqual([{ id: "trk-1", topic: "Rust" }]);
  });
});

describe("shutdownDaemon always terminates", () => {
  test("a clean stop exits 0 with no error output", async () => {
    await daemon.stop(); // the beforeEach daemon is unused by this pure-logic test
    let code: number | undefined;
    let err = "";
    await shutdownDaemon(
      () => Promise.resolve(),
      (c) => {
        code = c;
      },
      (line) => {
        err += line;
      },
    );
    expect(code).toBe(0);
    expect(err).toBe("");
  });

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

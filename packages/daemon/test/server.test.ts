import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, statSync, writeFileSync } from "node:fs";
import {
  type DispatchResponse,
  HandshakeReply,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { type DaemonRunHandle, runDaemon } from "../src/main";
import { cleanup, type RawClient, rawConnect, socketPathOf, tempEnv } from "./server-helpers";

// The socket front, exercised against a real tuitord per test (cheap — it is a process).
// Version mismatch, the malformed-input edges, the socket permissions, and concurrent stale-socket
// recovery.

let env: Record<string, string | undefined>;
let dir: string;
let daemon: DaemonRunHandle;

beforeEach(async () => {
  const t = tempEnv();
  env = t.env;
  dir = t.dir;
  daemon = await runDaemon(env);
});

afterEach(async () => {
  await cleanup(daemon, dir);
});

const HELLO = { kind: "hello", protocolVersion: PROTOCOL_VERSION };

async function handshaken(): Promise<RawClient> {
  const c = await rawConnect(socketPathOf(env));
  c.send(HELLO);
  const reply = HandshakeReply.parse(await c.next());
  expect(reply.kind).toBe("welcome");
  return c;
}

describe("handshake", () => {
  test("a version mismatch is refused then disconnected", async () => {
    const c = await rawConnect(socketPathOf(env));
    c.send({ kind: "hello", protocolVersion: PROTOCOL_VERSION + 1 });
    const reply = HandshakeReply.parse(await c.next());
    expect(reply.kind).toBe("handshake_refusal");
    if (reply.kind !== "handshake_refusal") throw new Error("unreachable");
    expect(reply.refusal.refused).toBe("protocol version");
    await Bun.sleep(20);
    expect(c.closed()).toBe(true);
  });

  test("garbage bytes before the handshake are refused, not crashed", async () => {
    const c = await rawConnect(socketPathOf(env));
    c.sendRaw("this is not json at all\n");
    const reply = HandshakeReply.parse(await c.next());
    expect(reply.kind).toBe("handshake_refusal");
    if (reply.kind !== "handshake_refusal") throw new Error("unreachable");
    expect(reply.refusal.refused).toBe("handshake");
    await Bun.sleep(20);
    expect(c.closed()).toBe(true);
  });
});

describe("Dispatch over the socket", () => {
  test("a malformed Dispatch envelope after handshake refuses without disconnecting", async () => {
    const c = await handshaken();
    const reply = c.next();
    c.send({ not: "a dispatch request" });
    const res = (await reply) as DispatchResponse;
    expect(res.result.outcome).toBe("refusal");
    // Connection survives — a second valid call still works.
    const reply2 = c.next();
    c.send({
      protocolVersion: PROTOCOL_VERSION,
      callId: "after",
      caller: "renderer",
      method: "tracks",
      params: {},
      context: { nowMs: 1 },
    });
    const res2 = (await reply2) as DispatchResponse;
    expect(res2.callId).toBe("after");
    expect(c.closed()).toBe(false);
    c.close();
  });

  test("garbage bytes mid-stream after a good handshake refuse the frame, keep the connection", async () => {
    const c = await handshaken();
    const reply = c.next();
    c.sendRaw("not json here\n");
    const res = (await reply) as DispatchResponse;
    expect(res.result.outcome).toBe("refusal");
    expect(c.closed()).toBe(false);
    c.close();
  });
});

describe("framing edges", () => {
  test("an oversized frame is refused and the connection closed", async () => {
    const c = await rawConnect(socketPathOf(env));
    // A single line larger than the cap, never terminated, must trip the buffer guard.
    c.sendRaw("x".repeat(MAX_FRAME_BYTES + 10));
    const reply = HandshakeReply.parse(await c.next());
    expect(reply.kind).toBe("handshake_refusal");
    if (reply.kind !== "handshake_refusal") throw new Error("unreachable");
    expect(reply.refusal.refused).toBe("oversized frame");
    await Bun.sleep(20);
    expect(c.closed()).toBe(true);
  });

  test("a client disconnecting mid-frame leaves the daemon serving other clients", async () => {
    const survivor = await handshaken();
    const victim = await handshaken();
    victim.sendRaw('{"protocolVersion":3,"callId":"half"');
    victim.close();
    await Bun.sleep(20);
    const reply = survivor.next();
    survivor.send({
      protocolVersion: PROTOCOL_VERSION,
      callId: "still-here",
      caller: "renderer",
      method: "tracks",
      params: {},
      context: { nowMs: 1 },
    });
    expect(((await reply) as DispatchResponse).callId).toBe("still-here");
    survivor.close();
  });
});

describe("permissions", () => {
  test("socket file is 0600 and runtime dir is 0700", () => {
    const sockPath = socketPathOf(env);
    const dirMode = statSync(daemon.paths.runtimeDir).mode & 0o777;
    const sockMode = statSync(sockPath).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(sockMode).toBe(0o600);
  });
});

describe("stale-socket recovery", () => {
  test("concurrent stale-recovery starts converge on exactly one live daemon (no winner-socket unlink)", async () => {
    // The TOCTOU the startup lock closes: with a stale socket present, two daemons can each
    // run probe→rmSync→bind interleaved — the loser unlinks the winner's freshly-bound LIVE
    // socket and binds its own, splitting clients across two daemons (or leaving a dead node).
    // Stop the shared daemon, drop a stale socket file, then race many starts: the lock makes
    // recovery single-threaded, so exactly one binds and the rest refuse — and the winner's
    // socket is live at the end, never unlinked.
    await daemon.stop();
    writeFileSync(socketPathOf(env), ""); // stale (non-listening) socket left by a "crash"

    const results = await Promise.allSettled(Array.from({ length: 6 }, () => runDaemon(env)));
    const winners = results.filter((r) => r.status === "fulfilled");
    const losers = results.filter((r) => r.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(5);
    for (const l of losers) {
      if (l.status === "rejected") expect(String(l.reason)).toMatch(/already serving/);
    }

    // The single winner's socket is live and answers a real handshake — proof no concurrent
    // recovery unlinked it out from under a bound listener.
    daemon = (winners[0] as PromiseFulfilledResult<DaemonRunHandle>).value;
    expect(existsSync(socketPathOf(env))).toBe(true);
    const c = await handshaken();
    c.close();
  });
});

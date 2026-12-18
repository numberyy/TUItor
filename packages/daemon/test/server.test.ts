import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, statSync, writeFileSync } from "node:fs";
import {
  type DispatchResponse,
  HandshakeReply,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { connect } from "bun";
import { type DaemonRunHandle, runDaemon } from "../src/main";
import { cleanup, type RawClient, rawConnect, socketPathOf, tempEnv } from "./server-helpers";

// The socket front, exercised against a real tuitord per test (cheap — it is a process).
// Handshake, version mismatch, a lesson round-trip through Dispatch→Registrar, concurrency,
// stale-socket recovery, and every named malformed-input edge.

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

let callN = 0;
function envelope(
  method: string,
  params: unknown,
  session?: string,
  caller: "renderer" | "agent" = "renderer",
) {
  callN += 1;
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: `c${callN}`,
    caller,
    method,
    params,
    context: { nowMs: 1000 + callN, session },
  };
}

// One call and its response (the connection must not be subscribed to anything that pushes).
function call(
  c: RawClient,
  method: string,
  params: unknown,
  session?: string,
  caller: "renderer" | "agent" = "renderer",
): Promise<DispatchResponse> {
  const reply = c.next();
  c.send(envelope(method, params, session, caller));
  return reply as Promise<DispatchResponse>;
}

// The tutor's first turn of a lesson: the plan and a placement question.
const FIRST_TURN = {
  turn: 1,
  plan: ["a", "b", "c", "d"].map((id) => ({ id, label: id })),
  question: {
    concept: "a",
    targetLevel: 1,
    form: "recall",
    kind: "free",
    text: "q",
    modelAnswer: "x",
  },
};

async function handshaken(): Promise<RawClient> {
  const c = await rawConnect(socketPathOf(env));
  c.send(HELLO);
  const reply = HandshakeReply.parse(await c.next());
  expect(reply.kind).toBe("welcome");
  return c;
}

describe("handshake", () => {
  test("a matching protocol version is welcomed", async () => {
    const c = await rawConnect(socketPathOf(env));
    c.send(HELLO);
    const reply = HandshakeReply.parse(await c.next());
    expect(reply.kind).toBe("welcome");
    expect(reply.protocolVersion).toBe(PROTOCOL_VERSION);
    c.close();
  });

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

  test("any request sent before the handshake is refused and disconnected", async () => {
    const c = await rawConnect(socketPathOf(env));
    // A well-formed Dispatch request, but no Hello first.
    c.send({
      protocolVersion: PROTOCOL_VERSION,
      callId: "early",
      caller: "renderer",
      method: "tracks",
      params: {},
      context: { nowMs: 0 },
    });
    const reply = HandshakeReply.parse(await c.next());
    expect(reply.kind).toBe("handshake_refusal");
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
  test("a lesson round-trips client -> socket -> Dispatch -> Registrar -> response", async () => {
    const c = await handshaken();
    await call(c, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, "s1");
    const res = await call(c, "tutorTurn", FIRST_TURN, "s1", "agent");
    expect(res.result.outcome).toBe("ok");
    c.close();
  });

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

  test("a malformed subscribe frame is refused (not thrown) and the connection survives", async () => {
    // `kind:"subscribe"` passes the discriminator but session:123 fails Subscribe.parse. The
    // old code called Subscribe.parse unguarded and threw a ZodError into Bun's data callback,
    // wedging the connection. It must now come back as a structured Refusal, connection intact.
    const c = await handshaken();
    const reply = c.next();
    c.send({ kind: "subscribe", session: 123 });
    const res = (await reply) as DispatchResponse;
    expect(res.result.outcome).toBe("refusal");
    expect(c.closed()).toBe(false);
    // A following well-formed dispatch on the SAME socket still gets answered — proof the
    // connection was not torn down by an uncaught throw.
    const reply2 = c.next();
    c.send({
      protocolVersion: PROTOCOL_VERSION,
      callId: "after-bad-sub",
      caller: "renderer",
      method: "tracks",
      params: {},
      context: { nowMs: 1 },
    });
    const res2 = (await reply2) as DispatchResponse;
    expect(res2.callId).toBe("after-bad-sub");
    c.close();
  });
});

describe("Digest push over the socket", () => {
  // A subscribed connection is pushed the session's Digests on the same socket, distinguished from
  // Dispatch responses by `kind: "digest"`. This is the agent's wake delivery (ADR-0017) exercised end
  // to end over the real socket front. The sessions are `ask` sittings, so every answer only wakes.
  const ask = (session: string) => ({ track: "t", topic: "Rust", session, posture: "answer" });

  test("a subscribe frame turns a connection into the session's Digest sink", async () => {
    const c = await handshaken();
    await call(c, "learnTrack", ask("ps"), "ps");
    c.send({ kind: "subscribe", session: "ps" });
    // The push lands first: it is written from the sink inside Dispatch.handle, before the response.
    c.send(envelope("answer", { kind: "text", text: "hello" }, "ps"));
    const first = (await c.next()) as { kind?: string; digest?: { text?: string } };
    expect(first).toMatchObject({ kind: "digest", digest: { text: "hello" } });
    const second = (await c.next()) as DispatchResponse;
    expect(second.result.outcome).toBe("ok");
    c.close();
  });

  test("an unsubscribed connection is never pushed a Digest", async () => {
    const c = await handshaken();
    await call(c, "learnTrack", ask("ns"), "ns");
    const only = await call(c, "answer", { kind: "text", text: "hello" }, "ns");
    expect(only.result.outcome).toBe("ok");
    // Give any (erroneous) push a chance to arrive; assert none did.
    await Bun.sleep(20);
    expect(c.pending()).toBe(0);
    c.close();
  });

  test("a disconnect drops the sink: a later wake is not delivered to the dead socket", async () => {
    // Subscribe on one connection, then close it. A second connection subscribes and must be the
    // one that receives a wake produced after the first is gone.
    const a = await handshaken();
    await call(a, "learnTrack", ask("ds"), "ds");
    a.send({ kind: "subscribe", session: "ds" });
    a.close();
    await Bun.sleep(20);

    const b = await handshaken();
    b.send({ kind: "subscribe", session: "ds" });
    b.send(envelope("answer", { kind: "text", text: "for-b" }, "ds"));
    const first = (await b.next()) as { kind?: string };
    expect(first.kind).toBe("digest");
    b.close();
  });
});

describe("live-screen push over the socket", () => {
  test("a subscribe_live frame is pushed the new Track state after a tutor turn", async () => {
    const c = await handshaken();
    await call(c, "learnTrack", { track: "t", topic: "Rust", session: "ls" }, "ls");
    c.send({ kind: "subscribe_live", session: "ls" });
    c.send(envelope("tutorTurn", FIRST_TURN, "ls", "agent"));
    const first = (await c.next()) as { kind?: string; op?: { type?: string } };
    expect(first).toMatchObject({ kind: "live", op: { type: "track" } });
    expect(((await c.next()) as DispatchResponse).result.outcome).toBe("ok");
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

  test("a truncated frame (no newline) yields no response until completed", async () => {
    const c = await rawConnect(socketPathOf(env));
    // Send a Hello with no trailing newline: the daemon must wait, not parse a partial line.
    c.sendRaw(JSON.stringify(HELLO));
    await Bun.sleep(60);
    expect(c.pending()).toBe(0); // nothing arrived: the partial frame is held, not parsed
    // Now complete the frame; the welcome arrives.
    c.sendRaw("\n");
    const reply = HandshakeReply.parse(await c.next());
    expect(reply.kind).toBe("welcome");
    c.close();
  });
});

describe("concurrency and lifecycle", () => {
  test("two concurrent clients interleave safely", async () => {
    const a = await handshaken();
    const b = await handshaken();

    const send = (c: RawClient, callId: string): Promise<DispatchResponse> => {
      const reply = c.next();
      c.send({
        protocolVersion: PROTOCOL_VERSION,
        callId,
        caller: "renderer",
        method: "tracks",
        params: {},
        context: { nowMs: 1 },
      });
      return reply as Promise<DispatchResponse>;
    };

    // Interleave: fire from both before awaiting either.
    const ra = send(a, "a-call");
    const rb = send(b, "b-call");
    const [resA, resB] = await Promise.all([ra, rb]);
    expect(resA.callId).toBe("a-call");
    expect(resB.callId).toBe("b-call");
    a.close();
    b.close();
  });

  test("a client disconnecting mid-request leaves the daemon serving other clients", async () => {
    const survivor = await handshaken();
    const victim = await rawConnect(socketPathOf(env));
    victim.send(HELLO);
    await victim.next(); // welcome
    // Send a partial frame then yank the connection.
    victim.sendRaw('{"protocolVersion":2,"callId":"half"');
    victim.close();
    await Bun.sleep(20);
    // The survivor still gets answered.
    const reply = survivor.next();
    survivor.send({
      protocolVersion: PROTOCOL_VERSION,
      callId: "still-here",
      caller: "renderer",
      method: "tracks",
      params: {},
      context: { nowMs: 1 },
    });
    const res = (await reply) as DispatchResponse;
    expect(res.callId).toBe("still-here");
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
  test("a stale socket file is cleaned and replaced on start", async () => {
    // Stop the daemon and assert the live socket is gone; then drop a stale file in its place
    // and start a fresh daemon — it must clean and re-bind, not refuse.
    await daemon.stop();
    expect(existsSync(socketPathOf(env))).toBe(false);
    // Simulate a crash that left a stale (non-listening) socket file behind.
    writeFileSync(socketPathOf(env), "");
    expect(existsSync(socketPathOf(env))).toBe(true);
    daemon = await runDaemon(env);
    // A fresh client handshakes against the replacement.
    const c = await handshaken();
    c.close();
  });

  test("starting a second daemon while one is live is refused (no double-bind)", async () => {
    await expect(runDaemon(env)).rejects.toThrow(/already serving/);
  });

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

describe("probe and detached", () => {
  test("an unconnectable socket path probes as not live", async () => {
    // A bare connect to a nonexistent path rejects; the recovery path treats it as stale.
    await expect(
      connect({
        unix: `${socketPathOf(env)}.nope`,
        socket: { data() {}, open() {}, close() {}, error() {} },
      }),
    ).rejects.toBeDefined();
  });
});

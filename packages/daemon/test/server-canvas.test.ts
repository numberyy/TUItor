import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type DispatchResponse, HandshakeReply, PROTOCOL_VERSION } from "@tuitor/schemas";
import { type DaemonRunHandle, runDaemon } from "../src/main";
import { VALID_QUIZ_PROPS } from "./helpers";
import { cleanup, type RawClient, rawConnect, socketPathOf, tempEnv } from "./server-helpers";

// The subscribe_canvas frame over the real socket front (live-session loop design §1): a live
// renderer subscribes and is pushed the session's current mounts (late attach) then every Canvas
// delta, distinguished from Dispatch responses by `kind: "canvas_update"`. Exercised end to end
// against a real tuitord per test (cheap — it is a process). The agent's Digest subscription and
// the renderer's Canvas subscription are independent topics on separate connections here.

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

const S = "cs";
const QUIZ = { kind: "prefab" as const, name: "quiz", props: VALID_QUIZ_PROPS };

// Drive a Dispatch call over a raw connection and await its response.
function call(c: RawClient, method: string, params: unknown, nowMs: number, callId: string) {
  const reply = c.next();
  c.send({
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller: "agent",
    method,
    params,
    context: { nowMs, session: S },
  });
  return reply as Promise<DispatchResponse>;
}

async function openSessionOver(c: RawClient): Promise<void> {
  await call(c, "openTrack", { id: "t", topic: "Rust", session: S }, 1000, "o0");
  await call(c, "openSession", { id: S, track: "t" }, 1001, "o1");
}

describe("subscribe_canvas push over the socket", () => {
  test("a subscribe_canvas frame streams the mount op a later mount produces", async () => {
    const agent = await handshaken();
    await openSessionOver(agent);

    // A second connection is the live renderer: it subscribes to the canvas topic.
    const renderer = await handshaken();
    renderer.send({ kind: "subscribe_canvas", session: S });
    await Bun.sleep(20); // let the subscribe register (nothing mounted yet → no snapshot)

    // The agent mounts a prefab; the renderer receives the canvas push.
    await call(agent, "mount", { handle: "h1", artifact: QUIZ, placement: "flow" }, 1002, "m0");
    const push = (await renderer.next()) as {
      kind?: string;
      op?: { type?: string; handle?: string };
    };
    expect(push.kind).toBe("canvas_update");
    expect(push.op?.type).toBe("mount");
    expect(push.op?.handle).toBe("h1");

    agent.close();
    renderer.close();
  });

  test("late attach: subscribing AFTER a mount pushes the current snapshot first", async () => {
    const agent = await handshaken();
    await openSessionOver(agent);
    await call(agent, "mount", { handle: "h1", artifact: QUIZ }, 1002, "m0");

    // Now the renderer attaches mid-session — it must catch up from the snapshot.
    const renderer = await handshaken();
    renderer.send({ kind: "subscribe_canvas", session: S });
    const first = (await renderer.next()) as {
      kind?: string;
      op?: { type?: string; handle?: string };
    };
    expect(first.kind).toBe("canvas_update");
    expect(first.op?.type).toBe("mount");
    expect(first.op?.handle).toBe("h1");

    agent.close();
    renderer.close();
  });

  test("an unsubscribed connection is never pushed a canvas op", async () => {
    const agent = await handshaken();
    await openSessionOver(agent);
    const other = await handshaken(); // never subscribes to canvas
    await call(agent, "mount", { handle: "h1", artifact: QUIZ }, 1002, "m0");
    await Bun.sleep(20);
    expect(other.pending()).toBe(0);
    agent.close();
    other.close();
  });

  test("a malformed subscribe_canvas frame is refused (not thrown) and the connection survives", async () => {
    const c = await handshaken();
    const reply = c.next();
    c.send({ kind: "subscribe_canvas", session: 123 }); // session must be a string
    const res = (await reply) as DispatchResponse;
    expect(res.result.outcome).toBe("refusal");
    expect(c.closed()).toBe(false);
    // A following well-formed call still answers — the connection was not torn down.
    const res2 = await call(c, "mayReveal", { item: "z" }, 1, "after");
    expect(res2.callId).toBe("after");
    c.close();
  });
});

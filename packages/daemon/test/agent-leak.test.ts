import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HandshakeReply, PROTOCOL_VERSION } from "@tuitor/schemas";
import {
  type AgentHandle,
  type AgentSpawnConfig,
  Dispatch,
  openDb,
  type ServerHandle,
  startServer,
} from "../src/index";
import { type RawClient, rawConnect } from "./server-helpers";

// F-AGENTLEAK: a live renderer leaving (its canvas subscription dropping on disconnect) must reap the
// session's spawned agent child — one orphan pi-agent per sitting would otherwise pile up on the
// long-lived daemon. But the reap must leave the Session OPEN, so warm resume re-spawns the agent via
// the next startAgent (never closeSession, which would break warm resume). Driven over a REAL socket
// server with a STUB spawn (token-free, controllable) — no real process, no terminal, no tokens.

type StubAgent = AgentHandle & { config: AgentSpawnConfig; stopped: boolean };

function stubSpawn() {
  const spawned: StubAgent[] = [];
  const spawn = (config: AgentSpawnConfig): AgentHandle => {
    const stub: StubAgent = {
      config,
      stopped: false,
      pid: () => (stub.stopped ? null : 4242),
      spawns: () => 1,
      gaveUp: () => false,
      stop: async () => {
        stub.stopped = true;
      },
    };
    spawned.push(stub);
    return stub;
  };
  return { spawn, spawned };
}

let dir: string;
let server: ServerHandle;
let sp: ReturnType<typeof stubSpawn>;
let socketPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-leak-"));
  socketPath = join(dir, "d.sock");
  sp = stubSpawn();
  const d = new Dispatch(openDb(":memory:"), undefined, {
    socketPath,
    dataDir: dir,
    spawn: sp.spawn,
  });
  server = startServer(d, socketPath, join(dir, "run"));
});

afterEach(async () => {
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

const HELLO = { kind: "hello", protocolVersion: PROTOCOL_VERSION };
const S = "leak-sess";

async function handshaken(): Promise<RawClient> {
  const c = await rawConnect(socketPath);
  c.send(HELLO);
  const reply = HandshakeReply.parse(await c.next());
  expect(reply.kind).toBe("welcome");
  return c;
}

function call(c: RawClient, method: string, params: unknown, nowMs: number, callId: string) {
  const reply = c.next();
  c.send({
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller: "renderer",
    method,
    params,
    context: { nowMs, session: S },
  });
  return reply as Promise<{ result: { outcome: string; value?: unknown } }>;
}

test("a renderer disconnect reaps the agent but leaves the Session open for warm resume (F-AGENTLEAK)", async () => {
  // A control connection opens the session and starts the agent (spawns one stub).
  const ctrl = await handshaken();
  await call(ctrl, "openTrack", { id: "t", topic: "Rust", session: S }, 1000, "o0");
  await call(ctrl, "openSession", { id: S, track: "t" }, 1001, "o1");
  const started = await call(ctrl, "startAgent", { adapter: "scripted" }, 1002, "a0");
  expect(started.result.value).toEqual({ spawned: true });
  expect(sp.spawned).toHaveLength(1);
  expect(sp.spawned[0]?.stopped).toBe(false);

  // The live renderer subscribes to the canvas topic, then drops its connection.
  const renderer = await handshaken();
  renderer.send({ kind: "subscribe_canvas", session: S });
  await Bun.sleep(20); // let the subscribe register
  renderer.close();
  await Bun.sleep(30); // let the close handler run (reap the agent)

  // The agent child was reaped — no orphan survives the renderer leaving.
  expect(sp.spawned[0]?.stopped).toBe(true);

  // The Session is STILL open (no closeSession): a fresh startAgent re-spawns a NEW child — warm
  // resume works. (If disconnect had closed the session, this would refuse; if it had left the dead
  // entry in the registry, this would be the idempotent no-op spawned:false.)
  const again = await call(ctrl, "startAgent", { adapter: "scripted" }, 1003, "a1");
  expect(again.result.value).toEqual({ spawned: true });
  expect(sp.spawned).toHaveLength(2);
  expect(sp.spawned[1]?.stopped).toBe(false);

  ctrl.close();
});

test("a renderer disconnect that never subscribed to canvas reaps no agent (no canvasSession armed)", async () => {
  const ctrl = await handshaken();
  await call(ctrl, "openTrack", { id: "t", topic: "Rust", session: S }, 1000, "o0");
  await call(ctrl, "openSession", { id: S, track: "t" }, 1001, "o1");
  await call(ctrl, "startAgent", { adapter: "scripted" }, 1002, "a0");
  expect(sp.spawned).toHaveLength(1);

  // A connection that handshakes but never subscribes to canvas drops — it drove no session's
  // canvas, so it must not reap any agent (the live agent belongs to the still-attached control).
  const bystander = await handshaken();
  await Bun.sleep(10);
  bystander.close();
  await Bun.sleep(30);
  expect(sp.spawned[0]?.stopped).toBe(false);

  ctrl.close();
});

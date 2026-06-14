import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, resolvePaths, runDaemon } from "@tuitor/daemon";
import {
  type AgentConn,
  type AgentPort,
  applyMoves,
  connectAgent,
  disconnectAgent,
  emitMove,
  nextDigest,
  runWakeLoop,
  type Script,
  ScriptError,
  ScriptedAgent,
} from "../src/index";
import { CONCEPT, SESSION, TRACK } from "./helpers";
import { connectRenderer, type RendererClient, waitUntil } from "./integration-helpers";

// The scripted adapter's loud-failure contract, exercised through the *real wake path*: a real
// daemon, a real socket, the real agent client receiving a real pushed Digest. The adapter is a
// test fixture — a Digest that matches no step, or one arriving after the script is exhausted,
// must surface as a thrown ScriptError, never a silent skip that would let a broken flow pass
// CI green. Driving it in-process (not as a child) lets the test catch the throw the supervised
// child would otherwise only crash on.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;
let renderer: RendererClient | undefined;
let agent: AgentConn | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-loud-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});

afterEach(async () => {
  if (agent) disconnectAgent(agent);
  renderer?.close();
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
  agent = undefined;
  renderer = undefined;
});

// Stand up renderer + agent and drive one learner message, returning the pushed Digest and the
// scripted agent so a test can feed the Digest in and assert the adapter's reaction.
async function wakeOnce(script: Script): Promise<{
  r: RendererClient;
  conn: AgentConn;
  sa: ScriptedAgent;
  digest: Awaited<ReturnType<typeof nextDigest>>;
}> {
  const socketPath = resolvePaths(env).socketPath;
  const r = await connectRenderer(socketPath, SESSION);
  renderer = r;
  let t = 1000;
  const ck = () => (t += 1000);
  await r.call("openTrack", { id: TRACK, topic: "Rust", session: SESSION }, ck());
  await r.call("openSession", { id: SESSION, track: TRACK }, ck());
  await r.call("upsertConcept", { id: CONCEPT, label: "B", track: TRACK, prereqs: [] }, ck());

  const conn = await connectAgent(socketPath, SESSION);
  agent = conn;
  const sa = new ScriptedAgent(script);
  await r.call(
    "emitEvent",
    { event: { kind: "learner_message", atMs: ck(), text: "teach me X" } },
    ck(),
  );
  const digest = await nextDigest(conn);
  return { r, conn, sa, digest };
}

describe("scripted adapter loud failure over the real wake path", () => {
  test("a Digest matching no script step throws ScriptError, never a silent skip", async () => {
    // The pushed wake is a learner_message; the only step expects a mechanical_burst.
    const { sa, digest } = await wakeOnce([{ match: { reason: "mechanical_burst" }, moves: [] }]);
    expect(() => sa.receive(digest)).toThrow(ScriptError);
    // The cursor did not advance — nothing was silently consumed.
    expect(sa.remaining()).toBe(1);
  });

  test("a Digest after the script is exhausted throws ScriptError", async () => {
    // An empty script has nothing to drive: the very first real wake exhausts it loudly.
    const { sa, digest } = await wakeOnce([]);
    expect(() => sa.receive(digest)).toThrow(/script exhausted/);
  });

  test("emitMove injects the connection session into every move's params, even one the move omits", async () => {
    // openActivity's Dispatch route requires `session` (dispatch.ts), but a move authored by an
    // adapter (e.g. callTool from the pi path) never names it — params carry only {id, kind}.
    // The single injection mechanism in emitMove must fill the session in from the connection;
    // if it didn't, the route's session: z.string() parse would fail and this would not be "ok".
    const { conn } = await wakeOnce([]);
    const res = await emitMove(
      conn,
      { method: "openActivity", params: { id: "act-x", kind: "quiz" } },
      1,
    );
    expect(res.result.outcome).toBe("ok");
  });

  test("a matched step drives its moves over the socket and the daemon answers", async () => {
    const script: Script = [
      {
        match: { reason: "learner_message" },
        moves: [{ kind: "dispatch", call: { method: "mayReveal", params: { item: "nope" } } }],
      },
    ];
    const { conn, sa, digest } = await wakeOnce(script);
    const moves = sa.receive(digest);
    const responses = await applyMoves(conn, moves, 1);
    // mayReveal on a missing item is a structured Refusal — proof the move round-tripped the
    // real Dispatch front door as the agent caller.
    expect(responses).toHaveLength(1);
    expect(responses[0]?.result.outcome).toBe("refusal");
  });
});

describe("agent client surfaces a daemon death instead of hanging forever", () => {
  test("a pending nextDigest rejects loudly when the daemon dies (no eternal await)", async () => {
    const socketPath = resolvePaths(env).socketPath;
    const r = await connectRenderer(socketPath, SESSION);
    renderer = r;
    const conn = await connectAgent(socketPath, SESSION);
    agent = conn;

    // The wake loop's await: park on the next Digest with nothing queued. Then kill the daemon.
    // Without close/error handlers this promise would never settle — the agent wedges silently.
    const pending = nextDigest(conn);
    await daemon.stop();
    await expect(pending).rejects.toThrow(/connection lost/);
  });

  test("an emitMove after the daemon is gone rejects rather than awaiting a reply that never comes", async () => {
    const socketPath = resolvePaths(env).socketPath;
    const r = await connectRenderer(socketPath, SESSION);
    renderer = r;
    const conn = await connectAgent(socketPath, SESSION);
    agent = conn;
    await daemon.stop();
    // Give the close event a tick to mark the connection lost.
    await waitUntil(async () => true, 1, 25);
    await expect(emitMove(conn, { method: "mayReveal", params: { item: "x" } }, 1)).rejects.toThrow(
      /connection lost/,
    );
  });

  // G7: the wake loop parked on the next Digest is the agent's IDLE state — tuitord owns its lifetime
  // and stopping the daemon (or the test daemon ending) closes the socket. That close must end the loop
  // QUIETLY, not surface an unhandled "daemon connection lost" rejection (the negative-path stderr noise
  // that masks a real future regression in a log-scan review). A real fault DURING a turn still throws —
  // covered by the scripted-adapter loud-failure tests above.
  test("the wake loop parked on the next Digest ends quietly when the daemon goes away", async () => {
    const socketPath = resolvePaths(env).socketPath;
    const r = await connectRenderer(socketPath, SESSION);
    renderer = r;
    const conn = await connectAgent(socketPath, SESSION);
    agent = conn;
    // A port whose turn must never run — the loop parks on the first Digest, then the daemon dies, so
    // no Digest ever arrives. If turn fired, the connection-loss path was misclassified.
    const port: AgentPort = {
      turn: async () => {
        throw new Error("turn must not run: the loop parked, then the connection dropped");
      },
    };
    const loop = runWakeLoop(conn, port, () => 1, { stopped: false });
    await daemon.stop();
    // Resolves (no throw): the parked-then-lost connection is the normal end-of-life, not a fault.
    await expect(loop).resolves.toBeUndefined();
  });
});

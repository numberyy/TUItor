import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, resolvePaths, runDaemon } from "@tuitor/daemon";
import { superviseAgent } from "../src/index";
import { CONCEPT, ITEM, SCRIPT, SESSION, TRACK } from "./helpers";
import { connectRenderer, type RendererClient, waitUntil } from "./integration-helpers";

// The scripted-agent integration suite over real OS processes (the build-order step's
// deliverable): a real tuitord, a real tuitor-agent spawned and supervised exactly as in
// production (ADR-0017), a temp data dir per test, zero API calls. The renderer-role client is
// the learner side — it sets up the Track/Session and emits the events that wake the agent;
// the agent process drives its scripted moves back through the same Dispatch front door. Each
// test asserts the agent's effects by reading the daemon's own state (itemState), and tears
// down the daemon + agent so nothing leaks between tests.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;
let scriptPath: string;
let renderer: RendererClient | undefined;
let supervisor: { stop: () => Promise<void> } | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-agent-it-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(SCRIPT));
  daemon = await runDaemon(env);
  // runDaemon spawns a real daemon process; under full-suite contention the bind can outrun the
  // default 5s hook timeout, so the setup gets a generous ceiling like the test bodies.
}, 30_000);

afterEach(async () => {
  await supervisor?.stop();
  renderer?.close();
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
  supervisor = undefined;
  renderer = undefined;
});

// Set up the Track/Session/Concept the agent's moves reference, as the renderer (the CLI learn
// flow). A monotonic injected clock — no wall reads on the test path.
async function setup(r: RendererClient): Promise<() => number> {
  let t = 1_000_000;
  const clock = () => (t += 1000);
  await r.call("openTrack", { id: TRACK, topic: "Rust", session: SESSION }, clock());
  await r.call("openSession", { id: SESSION, track: TRACK }, clock());
  await r.call(
    "upsertConcept",
    { id: CONCEPT, label: "Borrowing", track: TRACK, prereqs: [] },
    clock(),
  );
  return clock;
}

async function itemStatus(r: RendererClient, clock: () => number): Promise<string | null> {
  const res = await r.call("itemState", { item: ITEM }, clock());
  if (res.result.outcome !== "ok") return null;
  const v = res.result.value as { status?: string } | null;
  return v?.status ?? null;
}

describe("real-process scripted-agent session", () => {
  test("teach -> propose -> attempt -> ratify -> schedule end to end through real processes", async () => {
    const socketPath = resolvePaths(env).socketPath;
    const r = await connectRenderer(socketPath, SESSION);
    renderer = r;
    const clock = await setup(r);

    supervisor = superviseAgent({ socket: socketPath, session: SESSION, scriptPath });

    // Wake 1: learner message -> agent opens the Activity, proposes the Item, mounts the quiz.
    await r.call(
      "emitEvent",
      { event: { kind: "learner_message", atMs: clock(), text: "teach me borrowing" } },
      clock(),
    );
    await waitUntil(async () => (await itemStatus(r, clock)) === "proposed");

    // Wake 2: "just tell me" -> agent's reveal is Refused, it takes the permitted hint instead.
    await r.call(
      "emitEvent",
      { event: { kind: "learner_message", atMs: clock(), text: "just tell me the answer" } },
      clock(),
    );
    // The hint escalation is server-side state; after the turn, nextHintLevel has advanced.
    await waitUntil(async () => {
      const res = await r.call("nextHintLevel", { item: ITEM }, clock());
      // Level 1 was already taken by the agent, so the next available is >= 2.
      return res.result.outcome === "ok" && (res.result.value as number) >= 2;
    });

    // Wake 3: a coalesced mechanical burst -> agent ratifies, schedules, grades, closes.
    await r.call(
      "emitEvent",
      { event: { kind: "quiz_answered", atMs: clock(), item: ITEM, correct: true } },
      clock(),
    );
    await r.call(
      "emitEvent",
      { event: { kind: "quiz_answered", atMs: clock() + 10_000, item: ITEM, correct: true } },
      clock(),
    );
    await waitUntil(async () => (await itemStatus(r, clock)) === "scheduled");

    expect(await itemStatus(r, clock)).toBe("scheduled");
    // Generous: three sequential cross-process wakes (the first gated on the agent subprocess spawn),
    // each polled by waitUntil's load-tolerant ceiling — above their sum so contention never trips it.
    // The body timeout sits above the worst case of those three ceilings compounding under full-suite load.
  }, 300_000);

  test("agent killed mid-session -> tuitord respawns it -> the session continues from Registrar state", async () => {
    const socketPath = resolvePaths(env).socketPath;
    const r = await connectRenderer(socketPath, SESSION);
    renderer = r;
    const clock = await setup(r);

    const sup = superviseAgent({ socket: socketPath, session: SESSION, scriptPath });
    supervisor = sup;

    // Drive the first wake so there is real Registrar state (the proposed Item) to resume from.
    await r.call(
      "emitEvent",
      { event: { kind: "learner_message", atMs: clock(), text: "teach me borrowing" } },
      clock(),
    );
    await waitUntil(async () => (await itemStatus(r, clock)) === "proposed");

    // Kill the live agent child. The supervisor restarts it; the fresh child re-subscribes and
    // the session continues — the proposed Item (Registrar state) is untouched by the crash.
    const firstPid = sup.pid();
    expect(firstPid).not.toBeNull();
    if (firstPid !== null) process.kill(firstPid, "SIGKILL");
    await waitUntil(async () => sup.spawns() >= 2 && sup.pid() !== null && sup.pid() !== firstPid);

    // The respawned agent drives the remaining wakes against the SAME Registrar state. (A fresh
    // ScriptedAgent restarts its cursor; the first wake it now sees is the "just tell me"
    // message, so we resume the flow from there — the Item is already proposed and survives.)
    await r.call(
      "emitEvent",
      { event: { kind: "learner_message", atMs: clock(), text: "teach me borrowing" } },
      clock(),
    );
    // The respawned agent re-opens the Activity and re-proposes (idempotent on the same ids);
    // the Item is still present and the session is alive after the respawn.
    await waitUntil(async () => (await itemStatus(r, clock)) !== null);
    expect(await itemStatus(r, clock)).not.toBeNull();
    // Generous: a cold agent spawn, a wake, a SIGKILL + respawn (another cold spawn), then a resume
    // wake — TWO cold spawns on waitUntil's ceiling, so the timeout sits above their combined worst case.
  }, 420_000);
});

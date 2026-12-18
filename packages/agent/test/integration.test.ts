import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentHandle,
  type DaemonRunHandle,
  resolvePaths,
  runDaemon,
  spawnAgent,
} from "@tuitor/daemon";
import { TrackState } from "@tuitor/schemas";
import { SCRIPT, SESSION, TRACK } from "./helpers";
import { connectRenderer, type RendererClient, waitUntil } from "./integration-helpers";

// The scripted-agent integration suite over real OS processes: a real tuitord, a real tuitor-agent
// spawned and supervised by the daemon's own supervisor exactly as in production (ADR-0017), a temp
// data dir per test, zero API calls. The renderer-role client is the learner side — it opens the
// lesson and sends the answers that wake the agent; the agent process drives its scripted turns back
// through the same Dispatch front door. Each test asserts the agent's effects by reading the
// daemon's own state (trackState), and tears down the daemon + agent so nothing leaks between tests.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;
let scriptPath: string;
let renderer: RendererClient | undefined;
let agent: AgentHandle | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-agent-it-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(SCRIPT));
  daemon = await runDaemon(env);
  // runDaemon binds a real socket; under full-suite contention the bind can outrun the default 5s
  // hook timeout, so the setup gets a generous ceiling like the test bodies.
}, 30_000);

afterEach(async () => {
  await agent?.stop();
  renderer?.close();
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
  agent = undefined;
  renderer = undefined;
});

// Open the lesson as the renderer (the CLI learn flow) and start the scripted agent on it. A
// monotonic injected clock — no wall reads on the test path.
async function setup() {
  const socketPath = resolvePaths(env).socketPath;
  const r = await connectRenderer(socketPath, SESSION);
  renderer = r;
  let t = 1_000_000;
  const clock = () => (t += 1000);
  await r.call("learnTrack", { track: TRACK, topic: "Binary search" }, clock());
  const sup = spawnAgent({
    socketPath,
    session: SESSION,
    dataDir: dir,
    adapter: "scripted",
    scriptPath,
  });
  agent = sup;
  const state = async () => {
    const res = await r.call("trackState", {}, clock());
    if (res.result.outcome !== "ok") throw new Error(JSON.stringify(res.result));
    return TrackState.parse(res.result.value);
  };
  const answer = (params: Record<string, unknown>) => r.call("answer", params, clock());
  const turns = async (n: number) => waitUntil(async () => (await state()).turns === n);
  return { sup, state, answer, turns };
}

describe("real-process scripted-agent session", () => {
  test("the learner's answers wake the agent; its turns land in the daemon's record", async () => {
    const { state, answer, turns } = await setup();
    await answer({ kind: "text", text: "teach me binary search" });
    await turns(1);
    expect((await state()).phase).toBe("placement");
    // The agent's stale turn is refused; its next move is the right turn.
    await answer({ kind: "tellMe" });
    await turns(2);
    expect((await answer({ kind: "text", text: "A" })).result).toMatchObject({
      outcome: "ok",
      value: { verdict: "correct" },
    });
    await turns(3);
    // Generous: three sequential cross-process wakes (the first gated on the agent subprocess
    // spawn), each polled by waitUntil's load-tolerant ceiling.
  }, 300_000);

  test("agent killed mid-session -> the supervisor respawns it -> the lesson continues from the record", async () => {
    const { sup, answer, turns } = await setup();
    await answer({ kind: "text", text: "teach me binary search" });
    await turns(1);

    // The respawned child loads its script fresh, so it gets the rest of the lesson: the record
    // (turn 1, owned by the daemon) is what carries the lesson across the crash.
    writeFileSync(scriptPath, JSON.stringify(SCRIPT.slice(1)));
    const firstPid = sup.pid();
    expect(firstPid).not.toBeNull();
    if (firstPid !== null) process.kill(firstPid, "SIGKILL");
    await waitUntil(async () => sup.spawns() >= 2 && sup.pid() !== null && sup.pid() !== firstPid);

    await answer({ kind: "tellMe" });
    await turns(2);
    // Generous: TWO cold agent spawns on waitUntil's ceiling.
  }, 420_000);
});

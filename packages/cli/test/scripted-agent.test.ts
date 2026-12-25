import { afterEach, beforeEach, expect, test } from "bun:test";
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
import { PROTOCOL_VERSION, TrackState } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";

// The scripted adapter, the second adapter of the tutor process (ADR-0002): a real tuitord and a real
// tuitor-agent process that reads its turns from a script, with no model. The journeys drive the model
// adapter; this test keeps the scripted one working in the same process.

const SESSION = "scripted-sess";
const question = (concept: string) => ({
  concept,
  targetLevel: 1,
  form: "recall",
  kind: "free",
  text: `What do you know about ${concept}?`,
  rubric: ["names key idea", "explains why it works"],
  modelAnswer: "a",
});
const SCRIPT = [
  {
    match: { textIncludes: ["binary search"] },
    moves: [
      {
        kind: "dispatch",
        call: {
          method: "tutorTurn",
          params: {
            turn: 1,
            plan: ["halving", "invariant", "bounds", "complexity"].map((id) => ({ id, label: id })),
            question: question("halving"),
          },
        },
      },
    ],
  },
];

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;
let agent: AgentHandle | undefined;
let conn: Conn | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-scripted-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});
afterEach(async () => {
  await agent?.stop();
  if (conn) disconnect(conn);
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("the scripted tutor process answers the learner's first message with its script's turn", async () => {
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(SCRIPT));
  const c = await connectOrSpawn(env);
  conn = c;
  let n = 0;
  const send = (method: string, params: object) =>
    call(c, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `r${n++}`,
      caller: "renderer",
      method,
      params,
      context: { nowMs: 1000 + n, session: SESSION },
    });
  await send("learnTrack", { track: "track:bs", topic: "Binary search", session: SESSION });
  const socketPath = resolvePaths(env).socketPath;
  agent = spawnAgent({
    socketPath,
    session: SESSION,
    dataDir: dir,
    adapter: "scripted",
    scriptPath,
  });
  expect(
    (await send("answer", { kind: "text", text: "teach me binary search" })).result.outcome,
  ).toBe("ok");
  for (;;) {
    const res = await send("trackState", {});
    if (res.result.outcome !== "ok") throw new Error(JSON.stringify(res.result));
    const state = TrackState.parse(res.result.value);
    if (state.turns === 1) {
      expect(state.exchanges.at(-1)?.question?.text).toBe("What do you know about halving?");
      break;
    }
    await Bun.sleep(20);
  }
  expect(agent.spawns()).toBe(1);
}, 30_000);

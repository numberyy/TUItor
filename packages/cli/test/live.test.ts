import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliRenderer } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { type LiveSession, startLiveSession } from "../src/live";
import { reapDaemonsForDataDir } from "./daemon-reap";

// The CLI live session end-to-end through the REAL socket with the SCRIPTED agent (the zero-token
// integration driver). A real tuitord, a real tuitor-agent the daemon spawns on startAgent (scripted
// adapter, script by env), and the live renderer running in THIS process over a createTestRenderer-
// backed Shell — no real terminal, no API calls. The flow: the learner's first message wakes the
// scripted agent, whose first turn (the plan and a multiple-choice question) reaches the screen as a
// `track` push; the learner's answer is graded by the daemon and wakes the agent again, whose second
// turn opens a code question with its editor. Clean teardown: the renderer destroys, the daemon stops,
// no orphan agent/daemon survives.

const SESSION = "live-it-sess";
const TRACK = "track:live-it";

const PLAN = [
  { id: "move", label: "a move transfers ownership" },
  { id: "borrow", label: "a borrow lends it" },
  { id: "clone", label: "clone copies the data" },
  { id: "drop", label: "drop frees it" },
];

// The scripted agent's two steps. A digest it does not expect throws ScriptError (loud), so the second
// turn reaching the screen is end-to-end proof that the answer's wake reached the agent.
const SCRIPT = [
  {
    match: { textIncludes: ["Teach me"] },
    moves: [
      {
        kind: "dispatch",
        call: {
          method: "tutorTurn",
          params: {
            turn: 1,
            plan: PLAN,
            question: {
              concept: "move",
              targetLevel: 1,
              form: "recall",
              kind: "mcq",
              text: "Does passing a String move it?",
              options: ["it is copied", "it is moved", "it is dropped"],
              answerIndex: 1,
              modelAnswer: "it is moved",
            },
          },
        },
      },
    ],
  },
  {
    match: { textIncludes: ["B"] },
    moves: [
      {
        kind: "dispatch",
        call: {
          method: "tutorTurn",
          params: {
            turn: 2,
            question: {
              concept: "clone",
              targetLevel: 2,
              form: "apply",
              kind: "code",
              text: "Write twice(s): s joined to itself.",
              code: {
                language: "js",
                starter: "function twice(s) {\n  // your code\n}",
                tests: ['twice("ab") === "abab"'],
              },
              modelAnswer: "function twice(s) { return s + s; }",
            },
          },
        },
      },
    ],
  },
];

let daemon: DaemonRunHandle;
let dir: string;
let env: Record<string, string | undefined>;
let priorScript: string | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-cli-live-"));
  // The daemon spawns the agent (adapter "scripted") with its own inherited process.env, and the
  // supervisor reads TUITOR_AGENT_SCRIPT off it. The daemon runs IN THIS test process (runDaemon),
  // so its process.env IS ours — set the script path on it for the duration, restore it after. Zero
  // tokens (scripted adapter, no provider creds, the design's token-free integration driver).
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(SCRIPT));
  priorScript = process.env.TUITOR_AGENT_SCRIPT;
  process.env.TUITOR_AGENT_SCRIPT = scriptPath;
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
  // runDaemon spawns a real daemon process; under full-suite CPU contention the bind can outrun the
  // default 5s hook timeout, so the setup gets the same generous ceiling as the test body.
}, 30_000);

afterEach(async () => {
  await daemon.stop();
  // Reap any agent/daemon bound to this data dir so nothing leaks between tests (ORCH-1 posture).
  await reapDaemonsForDataDir(dir);
  rmSync(dir, { recursive: true, force: true });
  if (priorScript === undefined) delete process.env.TUITOR_AGENT_SCRIPT;
  else process.env.TUITOR_AGENT_SCRIPT = priorScript;
}, 15_000);

// Real-process integration budgets. The agent is a REAL spawned subprocess over the REAL socket, so
// under full-suite CPU contention a wake → tutor turn → live push → render round-trip can take many
// seconds. These poll loops EXIT EARLY on success, so a generous ceiling never slows the happy path —
// it only stops the deadline from racing the (load-starved) subprocess. COLD covers the first frame,
// which waits on the agent subprocess cold start (Bun + adapter load); WARM covers a round-trip once
// the agent is already running. Sized at 25ms/try (≈45s / ≈25s); the test timeout sits above their sum.
const COLD_POLL = 1800; // ≈45s — the first frame, gated on the agent subprocess spawn
const WARM_POLL = 1000; // ≈25s — a round-trip to an already-running agent (slow under heavy load)

async function waitForFrame(
  setup: { renderOnce: () => Promise<void>; captureCharFrame: () => string },
  needle: string,
  tries = WARM_POLL,
): Promise<string> {
  let f = "";
  for (let i = 0; i < tries; i++) {
    await setup.renderOnce();
    f = setup.captureCharFrame();
    if (f.includes(needle)) return f;
    await Bun.sleep(25);
  }
  throw new Error(`frame never showed "${needle}"; the last frame:\n${f}`);
}

test("a scripted-agent live session: a message wakes the agent, its turns render, an answer wakes it again", async () => {
  const conn = await connectOrSpawn(env);
  // A monotonic injected clock — no wall reads on the test path (the daemon journals against its own
  // nowMs).
  let t = 1_000_000;
  const clock = () => (t += 1000);
  await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "open-track",
    caller: "renderer",
    method: "learnTrack",
    params: { track: TRACK, topic: "Move semantics", session: SESSION, posture: "teach" },
    context: { nowMs: clock(), session: SESSION },
  });
  await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "start-agent",
    caller: "renderer",
    method: "startAgent",
    params: { adapter: "scripted" },
    context: { nowMs: clock(), session: SESSION },
  });

  // The live renderer in THIS process over a createTestRenderer-backed Shell — no real terminal.
  const setup = await createTestRenderer({ width: 80, height: 30 });
  const live = await startLiveSession(conn, SESSION, {
    clock,
    makeRenderer: async () => setup.renderer,
    record: false,
  });

  try {
    // The composer is focused on startup, so a keyboard learner can type to the tutor at once
    // (opentui autofocuses on a mouse click only).
    expect(live.shell.input?.focused).toBe(true);

    // The learner's first message: the Track owes the tutor its first turn, so `answer` records
    // nothing and wakes the scripted agent, whose turn reaches the screen as a `track` push.
    setup.mockInput.typeText("Teach me move semantics");
    setup.mockInput.pressEnter();
    const f1 = await waitForFrame(setup, "B  it is moved", COLD_POLL);
    expect(f1).toContain("Does passing a String move it?");
    expect(f1).toContain("a move transfers ownership");

    // The learner picks B: the daemon grades it (✓ Right) and wakes the agent, whose second turn opens a
    // code question with its editor.
    setup.mockInput.typeText("B");
    setup.mockInput.pressEnter();
    const f2 = await waitForFrame(setup, "Write twice(s)");
    expect(f2).toContain("✓ Right");
    expect(f2).toContain("function twice(s)");

    // The code question's editor takes focus when it opens. REGRESSION (q-in-widget): with the editor
    // focused, a bare `q` is code, NOT a session kill — the bare keys work only in the neutral state.
    const editor = live.lesson.codeEditor;
    expect(editor?.focused).toBe(true);
    setup.mockInput.pressKey("q");
    await setup.renderOnce();
    expect(editor?.focused).toBe(true);
    // Tab moves focus (opentui has no Tab traversal — live.ts drives it on the renderer's
    // keyInput): the editor → the neutral state → the composer → the editor.
    setup.mockInput.pressTab();
    await setup.renderOnce();
    expect(editor?.focused).toBe(false);
    expect(live.shell.input?.focused).toBe(false);
    setup.mockInput.pressTab();
    await setup.renderOnce();
    expect(live.shell.input?.focused).toBe(true);
    setup.mockInput.pressTab();
    await setup.renderOnce();
    expect(editor?.focused).toBe(true);
  } finally {
    // The live session ends cleanly on stop() — the driver loop resolves and the renderer is destroyed.
    live.stop();
    await live.done;
    disconnect(conn);
  }
  // Above the sum of the internal poll budgets (COLD + WARM ≈ 70s) so a load-starved subprocess trips
  // a clear per-wait error, never a bare test-timeout — and the happy path exits in ~seconds.
}, 100_000);

// One Dispatch call that must succeed, as the agent or the renderer: these tests play the tutor.
function sender(conn: Conn, session: string, clock: () => number) {
  return async (caller: "agent" | "renderer", method: string, params: object): Promise<void> => {
    const nowMs = clock();
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `soc-${nowMs}`,
      caller,
      method,
      params,
      context: { nowMs, session },
    });
    expect(res.result.outcome).toBe("ok");
  };
}

test("the code in the editor is there again after a quit and after a closed window", async () => {
  let t = 3_000_000;
  const clock = () => (t += 1000);
  // One sitting on the same Track: open its screen, write at the end of the first line, leave.
  const sitting = async (
    id: string,
    open: (send: ReturnType<typeof sender>) => Promise<void>,
    typed: string,
    leave: (live: LiveSession, renderer: CliRenderer) => void,
  ): Promise<string | undefined> => {
    const conn = await connectOrSpawn(env);
    await open(sender(conn, id, clock));
    const setup = await createTestRenderer({ width: 90, height: 30 });
    const live = await startLiveSession(conn, id, {
      clock,
      makeRenderer: async () => setup.renderer,
      record: false,
    });
    await waitForFrame(setup, "JavaScript");
    const before = live.lesson.codeEditor?.plainText;
    setup.mockInput.pressKey("END");
    await setup.mockInput.typeText(typed);
    leave(live, setup.renderer);
    await live.done;
    disconnect(conn);
    return before;
  };
  const track = "track:live-draft";
  const reopen = (id: string) => (send: ReturnType<typeof sender>) =>
    send("renderer", "openSession", { id, track });

  const first = await sitting(
    "draft-1",
    async (send) => {
      await send("renderer", "learnTrack", { track, topic: "Strings", session: "draft-1" });
      const question = SCRIPT[1]?.moves[0]?.call.params.question;
      await send("agent", "tutorTurn", { turn: 1, plan: PLAN, question });
    },
    " // one",
    (live) => live.stop(),
  );
  expect(first).toBe("function twice(s) {\n  // your code\n}");
  // What a signal does (the terminal window closed): the renderer goes first.
  const second = await sitting("draft-2", reopen("draft-2"), " two", (_, r) => r.destroy());
  expect(second).toBe("function twice(s) { // one\n  // your code\n}");
  const third = await sitting("draft-3", reopen("draft-3"), "", (live) => live.stop());
  expect(third).toBe("function twice(s) { // one two\n  // your code\n}");
}, 60_000);

test("the daemon stops during a lesson: the screen closes and the command says what to do", async () => {
  const conn = await connectOrSpawn(env);
  let t = 5_000_000;
  const clock = () => (t += 1000);
  await sender(conn, "lost-1", clock)("renderer", "learnTrack", {
    track: "track:live-lost",
    topic: "Strings",
    session: "lost-1",
  });
  const setup = await createTestRenderer({ width: 90, height: 30 });
  const live = await startLiveSession(conn, "lost-1", {
    clock,
    makeRenderer: async () => setup.renderer,
    record: false,
  });
  const why = live.done.then(
    () => "it ended with no reason",
    (e: Error) => e.message,
  );
  await daemon.stop();
  expect(await why).toBe(
    "the daemon stopped. Run the same command again: the recorded answers are safe",
  );
  expect(setup.renderer.isDestroyed).toBe(true);
  disconnect(conn);
}, 60_000);

// The Socratic lesson paints from the record (spec 12 §6.6): the turns are written through the REAL
// socket (the test stands in for the agent: no model), the daemon restarts on the same data dir, and a
// fresh attach must show the skill map, the history and the open question. An answer typed in the
// composer then round-trips through `answer` and the pushed `track` op.
test("a lesson paints from the record after a daemon restart, and an answer round-trips", async () => {
  const S2 = "live-socratic-sess";
  const conn = await connectOrSpawn(env);
  let t = 2_000_000;
  const clock = () => (t += 1000);
  const send = sender(conn, S2, clock);
  await send("renderer", "learnTrack", {
    track: "track:live-soc",
    topic: "Binary search",
    session: S2,
    posture: "teach",
  });
  await send("agent", "tutorTurn", {
    turn: 1,
    plan: [
      { id: "halving", label: "rule out half" },
      { id: "invariant", label: "target stays in range" },
      { id: "bounds", label: "lo and hi updates" },
      { id: "complexity", label: "why log n" },
    ],
    question: {
      concept: "halving",
      targetLevel: 2,
      form: "recall",
      kind: "free",
      text: "What does one comparison rule out?",
      modelAnswer: "half the range",
    },
  });
  await send("renderer", "answer", { kind: "text", text: "half of the range" });
  await send("agent", "tutorTurn", {
    turn: 2,
    grade: { verdict: "correct" },
    question: {
      concept: "invariant",
      targetLevel: 1,
      form: "recall",
      kind: "mcq",
      text: "Where can the target be?",
      options: ["in lo..hi", "anywhere", "at mid"],
      answerIndex: 0,
      modelAnswer: "in lo..hi",
    },
  });
  disconnect(conn);
  await daemon.stop();
  daemon = await runDaemon(env);

  const conn2 = await connectOrSpawn(env);
  const setup = await createTestRenderer({ width: 90, height: 30 });
  const live = await startLiveSession(conn2, S2, {
    clock,
    makeRenderer: async () => setup.renderer,
  });
  try {
    const frame = await waitForFrame(setup, "A  in lo..hi");
    expect(frame).toContain("Binary search  Placement test 2/4");
    expect(frame).toContain("rule out half");
    expect(frame).toContain("What does one comparison rule out?");
    expect(frame).toContain("❯ half of the range");
    expect(frame).toContain("✓ Right");
    expect(frame).toContain("Where can the target be?");
    expect(frame).not.toContain("tutor is thinking");
    // The status bar shows the keys of the composer, and after Tab the keys of the lesson.
    expect(frame).toContain("enter send   tab shortcuts");
    setup.mockInput.pressTab();
    await waitForFrame(setup, "r just tell me   p progress   q quit");
    setup.mockInput.pressTab();

    setup.mockInput.typeText("A");
    setup.mockInput.pressEnter();
    const after = await waitForFrame(setup, "❯ A");
    expect(after.match(/✓ Right/g)?.length).toBe(2);
    expect(after).toContain("tutor is thinking");
  } finally {
    // What a signal does (the terminal window closed): the session must end, not outlive its screen.
    setup.renderer.destroy();
    await live.done;
    disconnect(conn2);
  }
}, 60_000);

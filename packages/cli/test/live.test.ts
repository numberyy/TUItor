import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { call, connectOrSpawn, disconnect } from "../src/client";
import { coalesceSingleFlight, liveActivity, startLiveSession } from "../src/live";
import { reapDaemonsForDataDir } from "./daemon-reap";

// The CLI live session end-to-end through the REAL socket with the SCRIPTED agent (design §4-§5,
// the zero-token integration driver). A real tuitord, a real tuitor-agent the daemon spawns on
// startAgent (scripted adapter, fixture by env), and the live renderer running in THIS process over
// a createTestRenderer-backed Shell — no real terminal, no API calls. The flow: an initial
// learner_message wakes the scripted agent, it mounts a quiz; the daemon's canvas push reaches the
// live driver, which renders the quiz frame (asserted); the learner attempts it (an attempt Signal
// records, asserted via the daemon's own state); a follow-up event wakes the agent again and the
// digest reaches it (the scripted agent consumes its second step without throwing). Clean teardown:
// the renderer destroys, the daemon stops, no orphan agent/daemon survives.

const SESSION = "live-it-sess";
const TRACK = "track:live-it";
const ITEM = "live-it-i1";
const ACTIVITY = "live-it-a1";
const CONCEPT = "live-it-c1";

const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];

// The quiz the scripted agent mounts — valid registry props so the live driver renders it (not a
// Floor). The prompt is the frame assertion's needle.
const QUIZ_PROPS = {
  item: ITEM,
  activity: ACTIVITY,
  prompt: "Does passing a String move it?",
  context: "lesson",
  hints: HINTS,
  mode: { format: "mcq", options: ["copied", "moved"], answerIndex: 1 },
};

// The scripted agent's two-step session. Step 1 (the seed learner_message): open the Activity, author
// the Concept, propose the quiz Item, mount the quiz prefab. Step 2 (the learner's follow-up message,
// the live footer's immediate-wake path): mount a markdown follow-up — a fresh canvas push that proves
// the digest reached the agent AND that a second wake's effect renders. A mismatch or an exhausted
// script throws ScriptError (loud), so consuming both steps without error IS the proof the digest
// reached the scripted agent.
const SCRIPT = [
  {
    match: { reason: "learner_message", summaryIncludes: ["Teach me"] },
    moves: [
      {
        kind: "dispatch",
        call: { method: "openActivity", params: { id: ACTIVITY, session: SESSION, kind: "quiz" } },
      },
      {
        kind: "dispatch",
        call: {
          method: "upsertConcept",
          params: { id: CONCEPT, label: "Move", track: TRACK, prereqs: [], session: SESSION },
        },
      },
      {
        kind: "dispatch",
        call: {
          method: "propose",
          params: {
            proposal: {
              id: ITEM,
              graderType: "deterministic",
              prompt: QUIZ_PROPS.prompt,
              body: { format: "mcq", options: ["copied", "moved"], answerIndex: 1 },
              hints: HINTS,
              artifactRef: { artifact: "prefab", name: "quiz", props: {} },
              conceptLinks: [CONCEPT],
              activityId: ACTIVITY,
            },
            session: SESSION,
          },
        },
      },
      {
        kind: "dispatch",
        call: {
          method: "mount",
          // coupledPretest: this single-widget fixture mounts the quiz with no prior encoding, so it
          // declares the legitimate coupled-pretest shape to clear the encode-before-test gate (audit
          // P0-1). The fixture proves the live-loop plumbing, not a cold-quiz lesson arc.
          params: {
            handle: "q1",
            artifact: { kind: "prefab", name: "quiz", props: QUIZ_PROPS },
            coupledPretest: true,
          },
        },
      },
    ],
  },
  {
    // The learner answering the mounted quiz (a renderer-caller record) now wakes the agent with a
    // coalesced quiz_answered burst (mechanical_burst) — the answer-wake the daemon emits. The agent
    // simply acknowledges it (no move); consuming this step without a ScriptError proves the answer
    // reached it. Without this step the script would diverge on the burst that precedes "got it".
    match: { reason: "mechanical_burst", summaryIncludes: ["answered correctly"] },
    moves: [],
  },
  {
    match: { reason: "learner_message", summaryIncludes: ["got it"] },
    moves: [
      {
        kind: "dispatch",
        call: {
          method: "mount",
          params: {
            handle: "md1",
            artifact: { kind: "prefab", name: "markdown", props: { text: "Nice — String moved." } },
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
// under full-suite CPU contention a wake → mount → canvas-push → render round-trip can take many
// seconds. These poll loops EXIT EARLY on success, so a generous ceiling never slows the happy path —
// it only stops the deadline from racing the (load-starved) subprocess. COLD covers the first frame,
// which waits on the agent subprocess cold start (Bun + adapter load); WARM covers a round-trip once
// the agent is already running. Sized at 25ms/try (≈30s / ≈15s); the test timeout sits above their sum.
const COLD_POLL = 1800; // ≈45s — the first frame, gated on the agent subprocess spawn
const WARM_POLL = 1000; // ≈25s — a round-trip to an already-running agent (slow under heavy load)

async function waitForFrame(
  setup: { renderOnce: () => Promise<void>; captureCharFrame: () => string },
  needle: string,
  tries = WARM_POLL,
): Promise<string> {
  for (let i = 0; i < tries; i++) {
    await setup.renderOnce();
    const f = setup.captureCharFrame();
    if (f.includes(needle)) return f;
    await Bun.sleep(25);
  }
  throw new Error(`frame never showed "${needle}"`);
}

test("a scripted-agent live session: seed wakes the agent, the quiz push renders, the attempt records, the digest wakes it again", async () => {
  const conn = await connectOrSpawn(env);
  // The CLI flow opens the Track + native Session (a fresh learn). A monotonic injected clock — no
  // wall reads on the test path (the daemon journals against its own nowMs).
  let t = 1_000_000;
  const clock = () => (t += 1000);
  await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "open-track",
    caller: "renderer",
    method: "learnTrack",
    params: { track: TRACK, topic: "Move semantics", session: SESSION },
    context: { nowMs: clock(), session: SESSION },
  });

  // The daemon spawns the scripted agent for this session (idempotent, design §2).
  await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "start-agent",
    caller: "renderer",
    method: "startAgent",
    params: { adapter: "scripted" },
    context: { nowMs: clock(), session: SESSION },
  });

  // The live renderer in THIS process over a createTestRenderer-backed Shell — no real terminal.
  const setup = await createTestRenderer({ width: 70, height: 22 });
  const live = await startLiveSession(conn, SESSION, {
    clock,
    makeRenderer: async () => setup.renderer,
    // alternate-screen: a test renderer cannot capture native scrollback (split-footer's transcript),
    // so the integration test uses the robust one-buffer fallback where the whole UI is in the frame.
    mode: "alternate-screen",
  });

  try {
    // F-FOCUS: the footer input is focused on startup, so a keyboard learner can type to the tutor at
    // once (opentui 0.4.1 autofocuses on mouse-click only). Asserted before any mount arrives.
    expect(live.shell.input?.focused).toBe(true);

    // Seed the topic: the immediate-wake learner_message the live `learn` emits. It wakes the
    // scripted agent, which mounts the quiz → the daemon pushes a canvas op → the live driver renders.
    await live.client.call({
      method: "emitEvent",
      params: {
        event: { kind: "learner_message", atMs: clock(), text: "Teach me move semantics" },
      },
    });
    const f1 = await waitForFrame(setup, QUIZ_PROPS.prompt, COLD_POLL);
    expect(f1).toContain(QUIZ_PROPS.prompt);

    // The cells round-trip end-to-end through the REAL socket (v0.3 prereqs §3/§7): the live renderer
    // serializes its painted frame and pushes it via requestCells; an agent-role snapshot(detail:"cells")
    // then reads the real screen back. Proves the renderer→socket→daemon→snapshot path, not just the unit
    // round-trip.
    await live.pushCells();
    const cellsSnap = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "cells-snap",
      caller: "agent",
      method: "snapshot",
      params: { detail: "cells" },
      context: { nowMs: clock(), session: SESSION },
    });
    expect(cellsSnap.result.outcome).toBe("ok");
    const snapValue = cellsSnap.result.outcome === "ok" ? cellsSnap.result.value : null;
    const grid = (snapValue as { cellsDetail?: { rows: { char: string }[][] } }).cellsDetail;
    expect(grid).toBeDefined();
    const screen = (grid?.rows ?? []).map((row) => row.map((c) => c.char).join("")).join("\n");
    expect(screen).toContain(QUIZ_PROPS.prompt);

    // F-FOCUS: the footer input is the DEFAULT text target — when the quiz mounts it does NOT steal
    // focus, so a keyboard learner can always type to the tutor (the fix for the "double-click to type"
    // bug; the live driver only tracks the quiz as the Tab target).
    expect(live.shell.input?.focused).toBe(true);
    // Tab hands focus to the live widget (the quiz) so the learner can answer it (opentui 0.4.1 has no
    // Tab traversal — live.ts drives it). The live key handler is on the renderer's keyInput.
    setup.mockInput.pressTab();
    await setup.renderOnce();
    expect(live.shell.input?.focused).toBe(false);
    // REGRESSION (q-in-widget): the quiz now holds focus, so a bare `q` is INPUT to the widget, NOT a
    // session kill — the global quit fires only in the neutral state (neither footer nor widget focused).
    // Pressing q here must leave the session alive (proven by focus still toggling on the next Tab — a
    // stopped session destroys the renderer and Tab would be dead).
    setup.mockInput.pressKey("q");
    await setup.renderOnce();
    expect(live.shell.input?.focused).toBe(false); // unchanged: q did not quit, the widget is still focused
    // Tab again cycles focus back to the footer input (the default text target).
    setup.mockInput.pressTab();
    await setup.renderOnce();
    expect(live.shell.input?.focused).toBe(true);

    // The learner attempts the quiz: submit the (correct) MCQ choice. The quiz prefab is the second
    // child mounted on the transcript; drive its key handler directly (selection defaults to index 0,
    // arrow-down to the correct "moved", Enter submits an attempted Signal through the live socket).
    const quiz = setup.renderer.root
      .getChildren()[0]
      ?.getChildren()
      .find((c) => c.id === "transcript")
      ?.getChildren()
      .find((c) => c.id === `quiz-${ITEM}`) as {
      focus: () => void;
      onKeyDown?: (k: unknown) => void;
    };
    if (!quiz) throw new Error("quiz renderable not found on the Shell");
    quiz.focus();
    quiz.onKeyDown?.({ name: "down", ctrl: false, meta: false });
    quiz.onKeyDown?.({ name: "return", ctrl: false, meta: false });

    // The attempt Signal records server-side — assert via the daemon's own state, not the UI:
    // mayReveal stops refusing once a prior attempt exists (ADR-0005). Poll the read until it lands
    // (the submit is an async Dispatch round-trip over the socket).
    await waitForAttempt(conn, clock);

    // A follow-up learner message (the live footer's immediate-wake path) wakes the agent a SECOND
    // time; the digest carrying it reaches the scripted agent, which mounts the markdown follow-up.
    // The scripted agent throws on a digest it does not expect, so the follow-up frame rendering is
    // end-to-end proof the digest arrived. Emit through the same footer path the Shell uses.
    await live.client.call({
      method: "emitEvent",
      params: { event: { kind: "learner_message", atMs: clock(), text: "got it, what next?" } },
    });
    const f2 = await waitForFrame(setup, "String moved");
    expect(f2).toContain("String moved");
  } finally {
    live.stop();
    disconnect(conn);
    // The live session ends cleanly on stop() — the driver loop resolves and the renderer is destroyed.
    await live.done;
  }
  // Above the sum of the internal poll budgets (COLD + 2×WARM ≈ 95s) so a load-starved subprocess
  // trips a clear per-wait error, never a bare test-timeout — and the happy path exits in ~seconds.
}, 120_000);

// The attempt landed iff mayReveal stops refusing (reveal requires a prior attempt, ADR-0005). It
// reads the server-side record, so this asserts the attempt Signal actually reached the Registrar —
// not just that the UI thinks it submitted. Poll the read (the submit is an async socket round-trip).
async function waitForAttempt(
  conn: Awaited<ReturnType<typeof connectOrSpawn>>,
  clock: () => number,
  tries = WARM_POLL,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `reveal-${i}`,
      caller: "renderer",
      method: "mayReveal",
      params: { item: ITEM },
      context: { nowMs: clock(), session: SESSION },
    });
    if (res.result.outcome === "ok") return;
    await Bun.sleep(25);
  }
  throw new Error("the quiz attempt never recorded");
}

test("liveActivity names a stable session-scoped activity", () => {
  expect(liveActivity("sess:1")).toBe("sess:1:live");
});

// The cost-meter reentrancy guard (adversarial P2): the coalescer behind onApplied's `usage` refresh.
describe("coalesceSingleFlight (cost-meter reentrancy guard)", () => {
  // A queue of resolvers, one per started run, so a test can release runs one at a time and observe
  // that two never overlap.
  function makeRun() {
    const releasers: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    const run = () => {
      runs += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<void>((resolve) => {
        releasers.push(() => {
          active -= 1;
          resolve();
        });
      });
    };
    const releaseOne = async () => {
      releasers.shift()?.();
      // Drain microtasks so the .finally chain (and any queued trailing run) settles.
      await Promise.resolve();
      await Promise.resolve();
    };
    return { run, releaseOne, stats: () => ({ runs, maxActive, active }) };
  }

  test("never runs two refreshes concurrently and folds a burst into one trailing run", async () => {
    const h = makeRun();
    const fire = coalesceSingleFlight(h.run);

    // A burst of triggers while the first run is parked: only ONE run starts now.
    fire();
    fire();
    fire();
    fire();
    expect(h.stats().runs).toBe(1);
    expect(h.stats().maxActive).toBe(1);

    // Release the first run → the single coalesced trailing run fires (the four extra triggers folded
    // into exactly one), still never overlapping.
    await h.releaseOne();
    expect(h.stats().runs).toBe(2);
    expect(h.stats().maxActive).toBe(1);

    // Release the trailing run → nothing is queued, so no further run starts.
    await h.releaseOne();
    expect(h.stats().runs).toBe(2);
    expect(h.stats().active).toBe(0);

    // A fresh trigger after everything settled starts cleanly (the latch reset).
    fire();
    expect(h.stats().runs).toBe(3);
    await h.releaseOne();
  });
});

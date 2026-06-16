import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { LiveDriver } from "@tuitor/renderer";
import type { CanvasOp } from "@tuitor/schemas";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { call, connectOrSpawn, disconnect } from "../src/client";
import {
  coalesceSingleFlight,
  liveActivity,
  makeLiveOnApplied,
  SocketDispatchClient,
  startLiveSession,
} from "../src/live";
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
  // Neutralize the daemon's ambient idle/burst-flush tick (main.ts wakeTimer) for these
  // deliberately-driven sessions. The tick reads WALL-CLOCK Date.now(), but this test journals
  // events against an INJECTED monotonic clock (~1e6 ms), so nowMs − lastEventMs is always far
  // past the 90s idle threshold: the very first tick that lands while the window is empty emits an
  // unscripted `idle` wake. The scripted adapter is (by design) strict — an unmatched digest is a
  // loud ScriptError that crashes the agent, the supervisor respawns it with a fresh cursor, and the
  // follow-up mount never arrives — so a wall-clock tick firing in a gap between deliberate steps
  // flaked the run (~1/3 here). These tests drive every wake themselves and do NOT exercise idle
  // (idle-wake behavior is covered by eventdigest/tick-sessions); an interval well past the test
  // lifetime means the ambient tick never fires here. The env knob is the seam main.ts documents.
  env = { ...process.env, TUITOR_DATA_DIR: dir, TUITOR_TICK_INTERVAL_MS: "3600000" };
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
// the agent is already running. Sized at 25ms/try (≈45s / ≈25s); the test timeout sits above their sum.
// (These are the committed load-tolerant ceilings. An earlier change doubled them to paper over a
// "String moved" flake — but that flake was the ambient idle-tick race now fixed at its root in
// beforeEach; with no spurious agent crash/respawn the warm round-trip lands well inside 25s, so the
// ceilings are back to the documented baseline rather than masking a hang.)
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

// Phase 3c END-TO-END: the pinned plan SPINE actually RENDERS in a live session, driven by the REAL op
// stream. The prior 3c tests proved setSpine and refreshSpine in ISOLATION (a stubbed driver / a
// ScriptedClient), but NEVER that a `tool` CanvasOp END for ratifySyllabus — the op ONLY the pi adapter
// emits, so the scripted-agent path never exercised it — flows through the live makeLiveOnApplied hook to
// a VISIBLE rail. This is that chain end-to-end: a REAL tuitord, a Syllabus ratified through the real
// socket, then the live onApplied seam driven with an INJECTED ratifySyllabus `tool` op (phase:end), and
// captureCharFrame asserting the you-are-here rail is drawn with the ratified labels + the ◉ marker. It
// FAILS if the rail is not actually rendered (the bug the audit reported live). No agent/model/tokens —
// the ratify is direct renderer-caller dispatch and the op is injected, exactly as the pi adapter would.
test("a ratifySyllabus tool-op END renders the you-are-here plan spine end-to-end (3c live)", async () => {
  const SPINE_SESSION = "live-spine-sess";
  const SPINE_TRACK = "track:live-spine";
  const conn = await connectOrSpawn(env);
  let t = 2_000_000;
  const clock = () => (t += 1000);
  const rcall = (callId: string, method: string, params: Record<string, unknown>) =>
    call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId,
      caller: "renderer",
      method,
      params,
      context: { nowMs: clock(), session: SPINE_SESSION },
    });
  // Open the Track + Session, author the Concepts, propose + ratify the plan — all through the REAL
  // socket, so the daemon owns a genuinely-ratified arc the spine must read (not a fixture).
  await rcall("spine-track", "learnTrack", {
    track: SPINE_TRACK,
    topic: "Binary search",
    session: SPINE_SESSION,
  });
  const CONCEPTS: [string, string][] = [
    ["c-mid", "The midpoint check"],
    ["c-inv", "Loop invariant"],
    ["c-log", "Why O(log n)"],
  ];
  for (const [id, label] of CONCEPTS) {
    await rcall(`spine-uc-${id}`, "upsertConcept", {
      id,
      label,
      track: SPINE_TRACK,
      prereqs: [],
      session: SPINE_SESSION,
    });
  }
  await rcall("spine-prop", "proposeSyllabus", {
    track: SPINE_TRACK,
    concepts: ["c-mid", "c-inv", "c-log"],
    session: SPINE_SESSION,
  });
  await rcall("spine-rat", "ratifySyllabus", {
    track: SPINE_TRACK,
    approved: ["c-mid", "c-inv", "c-log"],
  });

  const setup = await createTestRenderer({ width: 90, height: 28 });
  const live = await startLiveSession(conn, SPINE_SESSION, {
    clock,
    makeRenderer: async () => setup.renderer,
    mode: "alternate-screen",
  });
  try {
    // Before the syllabus op arrives the rail is collapsed (no plan committed on screen yet).
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("The midpoint check");

    // Mimic the real mid-turn shape the audit hit: a flow lesson card already on the transcript when the
    // ratify op lands, so the test would catch the transcript bleeding up into the rail (the layout bug).
    live.shell.setThinking(true);
    const driver = new LiveDriver(
      live.shell,
      new SocketDispatchClient(conn, SPINE_SESSION, clock),
      liveActivity(SPINE_SESSION),
    );
    driver.apply({
      type: "mount",
      handle: "lesson-1",
      artifact: {
        kind: "prefab",
        name: "markdown",
        props: { text: "Binary search repeatedly halves the search range." },
      },
      placement: "flow",
    } as CanvasOp);

    // Drive the REAL production hook with the INJECTED ratifySyllabus tool END op — exactly what the pi
    // adapter forwards (toolName === the Dispatch method). This is the chain the scripted agent never
    // exercised: makeLiveOnApplied → coalesced refreshSpine → syllabusState({track:"live"}) → setSpine.
    const onApplied = makeLiveOnApplied();
    onApplied(
      { type: "tool", phase: "end", id: "rat-op", name: "ratifySyllabus" } as CanvasOp,
      driver,
    );

    // Poll a few frames for the coalesced async refresh (a socket round-trip) to land the rail.
    let frame = "";
    for (let i = 0; i < 80; i++) {
      await setup.renderOnce();
      frame = setup.captureCharFrame();
      if (frame.includes("The midpoint check")) break;
      await Bun.sleep(25);
    }
    // The rail is VISIBLE with every ratified Concept label and the you-are-here ◉ marker on the cursor
    // (the first not-done step). This assertion FAILS if setSpine never drew the rail (the live bug).
    expect(frame).toContain("plan"); // the rail title
    expect(frame).toContain("The midpoint check"); // ratified labels render on the rail
    expect(frame).toContain("Loop invariant");
    expect(frame).toContain("Why O(log n)");
    expect(frame).toContain("◉"); // the you-are-here marker on the current step
    // The transcript lesson card still renders cleanly BELOW the rail (a fixed-height rail never lets the
    // transcript bleed up into it — the dogfood layout corruption) and the input stays visible.
    expect(frame).toContain("Binary search repeatedly halves");
    expect(frame).toContain("message your tutor");
  } finally {
    live.stop();
    disconnect(conn);
    await live.done;
  }
}, 60_000);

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

// makeLiveOnApplied: the after-each-op hook driveLive fires. The review found the Phase-3c spine had ZERO
// production callers (setSpine was never INVOKED), so the rail stayed collapsed forever live — this is the
// wire that fixes it. These prove the trigger fires the right producer on the right op against a STUB driver
// (no daemon, no socket), so the wiring itself — not just the producer — is covered.
describe("makeLiveOnApplied (read-side producer wiring)", () => {
  // A stub LiveDriver that only counts which producer the hook called.
  function stubDriver() {
    const calls = { spine: 0, cost: 0, explain: 0 };
    const drv = {
      refreshSpine: async () => {
        calls.spine += 1;
      },
      refreshCostMeter: async () => {
        calls.cost += 1;
      },
      mountDeferredExplainBacks: async () => {
        calls.explain += 1;
        return 0;
      },
    } as unknown as LiveDriver;
    return { drv, calls };
  }

  const toolEnd = (name: string): CanvasOp =>
    ({ type: "tool", phase: "end", id: "t1", name }) as CanvasOp;

  test("a syllabus tool-op END refreshes the plan spine (3c — the missing wire)", async () => {
    const { drv, calls } = stubDriver();
    const onApplied = makeLiveOnApplied();
    for (const m of ["proposeSyllabus", "ratifySyllabus", "progressSyllabus"]) {
      onApplied(toolEnd(m), drv);
    }
    await Promise.resolve();
    await Promise.resolve();
    // Each of the three syllabus-mutating methods triggers a spine refresh (coalesced, so at least the
    // first lands synchronously and the rest fold into one trailing run — the rail always re-stamps).
    expect(calls.spine).toBeGreaterThanOrEqual(1);
    expect(calls.cost).toBe(0);
    expect(calls.explain).toBe(0);
  });

  test("a non-syllabus tool op and a tool-op START never refresh the spine (3c)", async () => {
    const { drv, calls } = stubDriver();
    const onApplied = makeLiveOnApplied();
    onApplied(toolEnd("mount"), drv); // a tool the spine doesn't care about
    onApplied(toolEnd("upsertConcept"), drv); // a curriculum tool, but not a syllabus arc move
    onApplied({ type: "tool", phase: "start", id: "t2", name: "ratifySyllabus" } as CanvasOp, drv); // start, not end
    await Promise.resolve();
    expect(calls.spine).toBe(0); // the rail only re-reads on a COMMITTED syllabus change (end), never on start
  });

  test("a usage op refreshes the cost meter; a mount op runs the explain-back producer", async () => {
    const { drv, calls } = stubDriver();
    const onApplied = makeLiveOnApplied();
    onApplied({ type: "usage", totalTokens: 100 } as CanvasOp, drv);
    onApplied(
      {
        type: "mount",
        handle: "h1",
        artifact: { kind: "prefab", name: "markdown", props: {} },
        placement: "flow",
      } as CanvasOp,
      drv,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(calls.cost).toBeGreaterThanOrEqual(1);
    expect(calls.explain).toBe(1);
    expect(calls.spine).toBe(0);
  });
});

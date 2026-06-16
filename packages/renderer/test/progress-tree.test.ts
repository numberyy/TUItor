import { expect, test } from "bun:test";
import type { CanvasOp } from "@tuitor/schemas";
import { LiveDriver } from "../src/livedriver";
import { Shell, type ShellTicker } from "../src/shell";
import { ScriptedClient, setupRenderer } from "./helpers";

// Progress-tree tests (progress-UX design §2). The wire still carries RAW Dispatch method names (the daemon
// stays honest), but the renderer now narrates them as a handful of learner-facing PHASES and collapses
// consecutive same-phase calls into ONE row. So these tests drive REAL method names (placeTrack,
// upsertConcept, proposeSyllabus, openActivity, mount, …) and assert the learner sees phase LABELS
// ("Planning your lesson", "Building the activity", "Drawing it on the canvas") — never the raw verbs.
//
// Three behaviours under guard:
//   §2a — a dim cold-start placeholder ("Getting your lesson ready…") shows the instant the tree is up, then
//         yields to the first real phase row.
//   §2b — the method→phase map + same-phase collapse: a spinning active phase, a check-marked done phase, a
//         ✖ failed phase, NO raw method names on screen.
//   §2c — the raw model reasoning trace is FOLDED by default (only shown under TUITOR_SHOW_REASONING).
// The new methods are driven HERE from HAND-WRITTEN CanvasOps through LiveDriver.apply (no agent wiring yet).
//
// Two golden states:
//   State (a) — the verbose tree while the canvas is empty (header+usage, active/done/failed phase rows, the
//               folded trace, the BRIGHT prose tail).
//   State (b) — a mounted lesson with ZERO tree residue. THE load-bearing regression guard: the first
//               applyMount calls setThinking(false), which destroyRecursively-s the whole tree, so there
//               is no frame where a rich progress tree and a mounted lesson coexist.

// A controllable ~1s ticker: capture the refresh callback so the test fires it by hand (deterministic, no
// real sleep), and record start/stop so the leak assertion can prove the interval was cleared.
function fakeTicker(): {
  ticker: ShellTicker;
  tick: () => void;
  running: () => boolean;
  stops: number;
} {
  const state = { fn: undefined as (() => void) | undefined, stops: 0 };
  return {
    ticker: {
      start(fn) {
        state.fn = fn;
        return {};
      },
      stop() {
        state.fn = undefined;
        state.stops += 1;
      },
    },
    tick: () => state.fn?.(),
    running: () => state.fn !== undefined,
    get stops() {
      return state.stops;
    },
  };
}

const LESSON_OP: CanvasOp = {
  type: "mount",
  handle: "m1",
  artifact: {
    kind: "prefab",
    name: "markdown",
    props: {
      text: "# Narrow the range\n\nBinary search throws away half the range each comparison.",
    },
  },
  placement: "flow",
};

async function progressShell(
  width = 84,
  height = 22,
): Promise<{
  shell: Shell;
  driver: LiveDriver;
  tick: () => void;
  running: () => boolean;
  stops: () => number;
  renderOnce: () => Promise<void>;
  frame: () => string;
  dispose: () => void;
}> {
  const setup = await setupRenderer(width, height);
  const client = new ScriptedClient();
  const t = fakeTicker();
  const shell = new Shell(setup.renderer, client, {
    mode: "alternate-screen",
    clock: () => 0,
    ticker: t.ticker,
  });
  const driver = new LiveDriver(shell, client, "a1");
  return {
    shell,
    driver,
    tick: t.tick,
    running: t.running,
    stops: () => t.stops,
    renderOnce: setup.renderOnce,
    frame: setup.captureCharFrame,
    dispose: () => {
      shell.destroy();
      setup.renderer.destroy();
    },
  };
}

// --- §2a: the cold-start placeholder shows instantly, then yields to the first real phase ------------

test("§2a: setThinking shows the dim cold-start placeholder, retired by the first real phase row", async () => {
  const { shell, driver, renderOnce, frame, dispose } = await progressShell(84, 8);
  try {
    // The instant the tree is up — before any tool ping — the learner sees the placeholder, not a blank.
    shell.setThinking(true);
    await renderOnce();
    expect(frame()).toContain("Getting your lesson ready…");

    // The first real phase ping retires the placeholder: the mapped phase narration takes over.
    driver.apply(toolOp("start", "t1", "placeTrack"));
    await renderOnce();
    const f = frame();
    expect(f).not.toContain("Getting your lesson ready…");
    expect(f).toContain("Planning your lesson");
  } finally {
    dispose();
  }
});

// --- State (a): the verbose tree while the canvas is empty -----------------------------------------

test("State (a): phase rows narrate active/done/failed phases (no raw method names), trace folded, BRIGHT prose", async () => {
  const { shell, driver, tick, renderOnce, frame, dispose } = await progressShell();
  try {
    shell.setThinking(true);

    // Planning phase: four real curriculum calls COLLAPSE into ONE "Planning your lesson" row, finished ✔.
    driver.apply(toolOp("start", "t1", "placeTrack"));
    driver.apply(toolOp("end", "t1", "placeTrack", { ok: true, ms: 400 }));
    driver.apply(toolOp("start", "t2", "upsertConcept"));
    driver.apply(toolOp("end", "t2", "upsertConcept", { ok: true, ms: 120 }));
    driver.apply(toolOp("start", "t3", "proposeSyllabus"));
    driver.apply(toolOp("end", "t3", "proposeSyllabus", { ok: true, ms: 300 }));
    driver.apply(toolOp("start", "t4", "ratifySyllabus"));
    driver.apply(toolOp("end", "t4", "ratifySyllabus", { ok: false })); // a failed call → the phase shows ✖
    // Building phase: openActivity FAILED stays visible (✖); then propose succeeds in the same phase.
    driver.apply(toolOp("start", "t5", "openActivity"));
    driver.apply(toolOp("end", "t5", "openActivity", { ok: false }));
    // Drawing phase: mount still in flight → spinner.
    driver.apply(toolOp("start", "t6", "mount")); // active → spinner

    // The raw reasoning trace (folded by default, §2c) and the streaming prose tail (BRIGHT, the one
    // full-contrast region).
    driver.apply({
      type: "trace",
      text: "picking a 7-element array so the midpoint is unambiguous",
    });
    driver.apply({ type: "text", text: "Binary search doesn't scan — it checks the middle" });

    // Live usage restamps the header's right cell (priced → cost shown).
    driver.apply({ type: "usage", totalTokens: 2100, costUsd: 0.03 });

    tick(); // advance the spinner one frame (deterministic, no real sleep)
    await renderOnce();
    const f = frame();

    // Header: the elapsed clock + the right-aligned live usage cell.
    expect(f).toContain("tutor is thinking…");
    expect(f).toContain("2.1k tok"); // compact token count
    expect(f).toContain("$0.03"); // priced → cost shown

    // Learner-facing PHASE rows — the planning phase failed (✖), the building phase failed (✖), the drawing
    // phase still runs (spinner). NO raw method names leak.
    expect(f).toContain("Planning your lesson");
    expect(f).toContain("Building the activity");
    expect(f).toContain("Drawing it on the canvas");
    expect(f).toContain("✖"); // a failed phase stays visible, never hidden
    expect(f).not.toContain("placeTrack");
    expect(f).not.toContain("upsertConcept");
    expect(f).not.toContain("proposeSyllabus");
    expect(f).not.toContain("openActivity");
    expect(f).not.toContain("mount");

    // The raw reasoning trace is FOLDED by default (§2c) — the learner does NOT see the model monologue.
    expect(f).not.toContain("midpoint is unambiguous");
    // The BRIGHT streaming prose tail (with its caret) IS shown — the one full-contrast region.
    expect(f).toContain("Binary search doesn't scan");
    expect(f).toContain("▌"); // the prose caret while streaming

    expect(f).toMatchSnapshot();
  } finally {
    dispose();
  }
});

// Same-phase collapse guard: many planning calls produce exactly ONE "Planning your lesson" row.
test("consecutive same-phase calls collapse into ONE phase row (never one row per tool)", async () => {
  const { shell, driver, renderOnce, frame, dispose } = await progressShell(84, 14);
  try {
    shell.setThinking(true);
    driver.apply(toolOp("start", "t1", "placeTrack"));
    driver.apply(toolOp("end", "t1", "placeTrack", { ok: true, ms: 200 }));
    driver.apply(toolOp("start", "t2", "upsertConcept"));
    driver.apply(toolOp("end", "t2", "upsertConcept", { ok: true, ms: 120 }));
    driver.apply(toolOp("start", "t3", "proposeSyllabus"));
    driver.apply(toolOp("end", "t3", "proposeSyllabus", { ok: true, ms: 300 }));
    await renderOnce();
    const f = frame();
    // ONE row for the whole planning phase, now check-marked — not three stacked rows.
    expect((f.match(/Planning your lesson/g) ?? []).length).toBe(1);
    expect(f).toContain("✔");
  } finally {
    dispose();
  }
});

// §2c opt-in: the raw reasoning trace surfaces when TUITOR_SHOW_REASONING is set (dev-only).
test("§2c: the reasoning trace is shown when TUITOR_SHOW_REASONING is set", async () => {
  const prior = process.env.TUITOR_SHOW_REASONING;
  process.env.TUITOR_SHOW_REASONING = "1";
  const { shell, driver, renderOnce, frame, dispose } = await progressShell(84, 10);
  try {
    shell.setThinking(true);
    driver.apply(toolOp("start", "t1", "mount"));
    driver.apply({
      type: "trace",
      text: "picking a 7-element array so the midpoint is unambiguous",
    });
    await renderOnce();
    expect(frame()).toContain("midpoint is unambiguous");
  } finally {
    dispose();
    if (prior === undefined) delete process.env.TUITOR_SHOW_REASONING;
    else process.env.TUITOR_SHOW_REASONING = prior;
  }
});

// --- State (b): a mounted lesson with ZERO tree residue (the load-bearing regression guard) --------

test("State (b): the first mount destroys the WHOLE tree — zero residue beside the lesson", async () => {
  const { shell, driver, tick, running, stops, renderOnce, frame, dispose } = await progressShell();
  try {
    // Build the fullest possible tree (every region populated), so "zero residue" is a real claim.
    shell.setThinking(true);
    driver.apply(toolOp("start", "t1", "placeTrack"));
    driver.apply(toolOp("end", "t1", "placeTrack", { ok: true, ms: 400 }));
    driver.apply(toolOp("start", "t2", "mount")); // active
    driver.apply({
      type: "trace",
      text: "picking a 7-element array so the midpoint is unambiguous",
    });
    driver.apply({ type: "text", text: "Binary search doesn't scan — it checks the middle" });
    driver.apply({ type: "usage", totalTokens: 2100, costUsd: 0.03 });
    await renderOnce();
    expect(frame()).toContain("tutor is thinking…"); // the verbose tree is up
    expect(frame()).toContain("Planning your lesson"); // a real phase row landed
    expect(running()).toBe(true); // the ~1s ticker is scheduled

    // The agent responds with the lesson. applyMount calls setThinking(false) FIRST, which destroys the
    // whole tree in the same frame — there is no frame where the tree and the lesson coexist.
    driver.apply(LESSON_OP);
    await renderOnce();
    const f = frame();

    // The lesson is up…
    expect(f).toContain("Narrow the range");
    expect(f).toContain("throws away half the range");

    // …and EVERY region of the tree is gone — header, phase rows, prose tail, usage, placeholder.
    expect(f).not.toContain("tutor is thinking…");
    expect(f).not.toContain("Getting your lesson ready…");
    expect(f).not.toContain("Planning your lesson");
    expect(f).not.toContain("Drawing it on the canvas");
    expect(f).not.toContain("Binary search doesn't scan"); // prose tail gone
    expect(f).not.toContain("2.1k tok"); // usage cell gone
    expect(f).not.toContain("▌"); // no streaming caret residue

    // The progress-tree renderable itself is gone from the transcript, and the ticker was cleared (no leak).
    expect(shell.transcript.getRenderable("progress-tree")).toBeUndefined();
    expect(running()).toBe(false);
    expect(stops()).toBe(1);

    // A subsequent tick is inert — no tree to repaint, no resurrection.
    tick();
    await renderOnce();
    expect(frame()).not.toContain("tutor is thinking…");

    expect(f).toMatchSnapshot();
  } finally {
    dispose();
  }
});

function toolOp(
  phase: "start" | "end",
  id: string,
  name: string,
  end?: { ok?: boolean; ms?: number },
): CanvasOp {
  return { type: "tool", phase, id, name, ...(end ?? {}) };
}

// The no-progress watchdog (the HANG case the error card cannot catch): when a wake gets NO reply at all —
// a dead/empty credential, a stalled connection, a silently wedged agent — there is no stopReason:"error" to
// surface, just an ever-counting spinner. After NO_PROGRESS_SECONDS with no tool ping / tokens / trace / mount
// the shell adds an actionable line. A mutable clock drives the elapsed reading deterministically.
async function watchdogShell(): Promise<{
  shell: Shell;
  setNow: (ms: number) => void;
  tick: () => void;
  renderOnce: () => Promise<void>;
  frame: () => string;
  dispose: () => void;
}> {
  const setup = await setupRenderer(84, 16);
  const client = new ScriptedClient();
  const t = fakeTicker();
  let now = 0;
  const shell = new Shell(setup.renderer, client, {
    mode: "alternate-screen",
    clock: () => now,
    ticker: t.ticker,
  });
  return {
    shell,
    setNow: (ms) => {
      now = ms;
    },
    tick: t.tick,
    renderOnce: setup.renderOnce,
    frame: setup.captureCharFrame,
    dispose: () => {
      shell.destroy();
      setup.renderer.destroy();
    },
  };
}

test("no-progress watchdog: a wake with NO reply surfaces an actionable line past the threshold", async () => {
  const { shell, setNow, tick, renderOnce, frame, dispose } = await watchdogShell();
  try {
    shell.setThinking(true);
    // Just under the threshold: only the spinner, no warning yet.
    setNow(59_000);
    tick();
    await renderOnce();
    expect(frame()).not.toContain("No response from the tutor yet");
    // Past the threshold with NO progress signal: the actionable line appears.
    setNow(61_000);
    tick();
    await renderOnce();
    expect(frame()).toContain("No response from the tutor yet");
    expect(frame()).toContain("tuitor doctor");
  } finally {
    dispose();
  }
});

test("no-progress watchdog: a slow-but-working wake that streamed SOMETHING never warns", async () => {
  const { shell, setNow, tick, renderOnce, frame, dispose } = await watchdogShell();
  try {
    shell.setThinking(true);
    // A real progress signal arrived (a tool ping) — the turn is working, merely slow.
    shell.showToolActivity({ phase: "start", id: "t1", name: "placeTrack" });
    setNow(120_000);
    tick();
    await renderOnce();
    expect(frame()).not.toContain("No response from the tutor yet");
  } finally {
    dispose();
  }
});

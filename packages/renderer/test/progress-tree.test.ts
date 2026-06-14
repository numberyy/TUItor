import { expect, test } from "bun:test";
import type { CanvasOp } from "@tuitor/schemas";
import { LiveDriver } from "../src/livedriver";
import { Shell, type ShellTicker } from "../src/shell";
import { ScriptedClient, setupRenderer } from "./helpers";

// Progress-tree tests (progress-UX design §5). The loose thinkingLine + thinkingTrace are promoted into
// ONE `progress-tree` BoxRenderable in the transcript floor, with four child regions: header (clock +
// spinner + live usage), tool rows, the reasoning trace, and the streaming prose tail. The three contrast
// tiers (dim rows, dim trace, BRIGHT prose) are the anti-distraction engine. The new methods are driven
// HERE from HAND-WRITTEN CanvasOps through LiveDriver.apply (no agent wiring yet).
//
// Two golden states:
//   State (a) — the verbose tree while the canvas is empty (header+usage, active/done/failed tool rows,
//               the dim trace, the BRIGHT prose tail).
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

// --- State (a): the verbose tree while the canvas is empty -----------------------------------------

test("State (a): the progress tree shows header+usage, active/done/failed tool rows, dim trace, and BRIGHT prose", async () => {
  const { shell, driver, tick, renderOnce, frame, dispose } = await progressShell();
  try {
    shell.setThinking(true);

    // Two tool calls: one finished cleanly (✔), one finished failed (✖, stays visible), one still active.
    driver.apply(toolOp("start", "t1", "search_memory", "binary-search"));
    driver.apply(toolOp("end", "t1", "search_memory", "binary-search", { ok: true, ms: 400 }));
    driver.apply(toolOp("start", "t2", "run_probe", "midpoint"));
    driver.apply(toolOp("end", "t2", "run_probe", "midpoint", { ok: false }));
    driver.apply(toolOp("start", "t3", "mount_scene", "steps: 4")); // active → spinner

    // The reasoning trace (dim, tier two) and the streaming prose tail (BRIGHT, tier three).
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

    // Tool rows: a clean finish (✔ + duration), a failure (✖, still visible), an active row (spinner).
    expect(f).toContain("search_memory(binary-search)");
    expect(f).toContain("✔ 0.4s");
    expect(f).toContain("run_probe(midpoint)");
    expect(f).toContain("✖"); // the failed row stays visible, never hidden
    expect(f).toContain("mount_scene(steps: 4)");

    // The dim reasoning trace and the BRIGHT streaming prose tail (with its caret).
    expect(f).toContain("midpoint is unambiguous");
    expect(f).toContain("Binary search doesn't scan");
    expect(f).toContain("▌"); // the prose caret while streaming

    expect(f).toMatchSnapshot();
  } finally {
    dispose();
  }
});

// In-place mutation guard: a tool start then end mutates the SAME row, never stacks a second.
test("a tool start→end mutates one row in place (never two rows for the same id)", async () => {
  const { shell, driver, renderOnce, frame, dispose } = await progressShell(84, 14);
  try {
    shell.setThinking(true);
    driver.apply(toolOp("start", "t1", "search_memory", "x"));
    driver.apply(toolOp("end", "t1", "search_memory", "x", { ok: true, ms: 1100 }));
    await renderOnce();
    const f = frame();
    // One row, now showing the result — not a leftover spinner row plus a result row.
    expect(f).toContain("search_memory(x)");
    expect(f).toContain("✔ 1.1s");
    expect((f.match(/search_memory/g) ?? []).length).toBe(1);
  } finally {
    dispose();
  }
});

// --- State (b): a mounted lesson with ZERO tree residue (the load-bearing regression guard) --------

test("State (b): the first mount destroys the WHOLE tree — zero residue beside the lesson", async () => {
  const { shell, driver, tick, running, stops, renderOnce, frame, dispose } = await progressShell();
  try {
    // Build the fullest possible tree (every region populated), so "zero residue" is a real claim.
    shell.setThinking(true);
    driver.apply(toolOp("start", "t1", "search_memory", "binary-search"));
    driver.apply(toolOp("end", "t1", "search_memory", "binary-search", { ok: true, ms: 400 }));
    driver.apply(toolOp("start", "t2", "mount_scene", "steps: 4")); // active
    driver.apply({
      type: "trace",
      text: "picking a 7-element array so the midpoint is unambiguous",
    });
    driver.apply({ type: "text", text: "Binary search doesn't scan — it checks the middle" });
    driver.apply({ type: "usage", totalTokens: 2100, costUsd: 0.03 });
    await renderOnce();
    expect(frame()).toContain("tutor is thinking…"); // the verbose tree is up
    expect(running()).toBe(true); // the ~1s ticker is scheduled

    // The agent responds with the lesson. applyMount calls setThinking(false) FIRST, which destroys the
    // whole tree in the same frame — there is no frame where the tree and the lesson coexist.
    driver.apply(LESSON_OP);
    await renderOnce();
    const f = frame();

    // The lesson is up…
    expect(f).toContain("Narrow the range");
    expect(f).toContain("throws away half the range");

    // …and EVERY region of the tree is gone — header, tool rows, trace, prose tail, usage.
    expect(f).not.toContain("tutor is thinking…");
    expect(f).not.toContain("search_memory");
    expect(f).not.toContain("mount_scene");
    expect(f).not.toContain("midpoint is unambiguous"); // trace gone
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
  summary: string,
  end?: { ok?: boolean; ms?: number },
): CanvasOp {
  return { type: "tool", phase, id, name, summary, ...(end ?? {}) };
}

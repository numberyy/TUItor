import { describe, expect, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import type {
  AnimationTransportProps,
  ExecutionStepperProps,
  ManipulableParamProps,
  OverviewMapProps,
} from "@tuitor/schemas";
import { animationTransportPrefab, transportMarkdown } from "../src/prefabs/animation-transport";
import { executionStepperPrefab, stepperMarkdown } from "../src/prefabs/execution-stepper";
import {
  foldBindings,
  manipulableMarkdown,
  manipulableParamPrefab,
} from "../src/prefabs/manipulable-param";
import { mapMarkdown, overviewMapPrefab } from "../src/prefabs/overview-map";
import { mountInteractive, ScriptedClient } from "./helpers";

// Slice R3 — the interactive/animated canvas prefabs: the execution stepper, the animation
// transport, the manipulable-parameter slider, and the persistent overview/map. Golden char frames
// (createTestRenderer + captureCharFrame) for every form plus a stepped frame (the stepper paged, the
// transport advanced, a slider moved, the map cursor moved) and a degrade-to-markdown landing for
// each. Deterministic and token-free: the prefabs decide no pedagogy and never call Dispatch (no
// autoplay timer fires in any test — every frame is a pure function of props + the paged-to position),
// so the snapshots are stable.

function key(name: string, mods: Partial<KeyEvent> = {}): KeyEvent {
  return { name, ctrl: false, meta: false, shift: false, ...mods } as KeyEvent;
}

// ── execution stepper ──────────────────────────────────────────────────────────────────────────
const STEPPER: ExecutionStepperProps = {
  version: 1,
  language: "py",
  source: ["def add(a, b):", "    s = a + b", "    return s", "add(2, 3)"].join("\n"),
  frames: [
    {
      currentLine: 4,
      stack: [{ func: "<module>", vars: [] }],
      note: "call add(2, 3)",
    },
    {
      currentLine: 2,
      stack: [
        { func: "<module>", vars: [] },
        {
          func: "add",
          vars: [
            { name: "a", value: "2" },
            { name: "b", value: "3" },
          ],
        },
      ],
      heap: [{ id: "@1", kind: "frame", fields: [{ name: "s", value: "5" }] }],
      output: "",
    },
    {
      currentLine: 3,
      stack: [
        { func: "<module>", vars: [] },
        { func: "add", vars: [{ name: "s", value: "5" }] },
      ],
      predict: { predictPrompt: "What does add return?" },
    },
  ],
};

describe("execution stepper", () => {
  test("base frame shows the code with no current line and a start affordance", async () => {
    const setup = await mountInteractive(
      executionStepperPrefab,
      STEPPER,
      new ScriptedClient(),
      80,
      18,
    );
    try {
      const root = setup.renderer.root.getRenderable("execution-stepper");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("def add(a, b):");
      expect(frame).toContain("a trace in 3 frames");
      expect(frame).toContain("[space] start the trace");
      expect(root).toBeDefined();
    } finally {
      setup.dispose();
    }
  });

  test("stepping forward marks the current line and shows the stack + heap", async () => {
    const setup = await mountInteractive(
      executionStepperPrefab,
      STEPPER,
      new ScriptedClient(),
      80,
      18,
    );
    try {
      const root = setup.renderer.root.getRenderable("execution-stepper");
      const onKey = (k: KeyEvent) => root?.onKeyDown?.(k);
      onKey(key("space")); // frame 1
      onKey(key("n")); // frame 2 — the stack/heap frame
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("frame 2/3");
      expect(frame).toContain("add"); // the active stack frame
      expect(frame).toContain("a = 2");
      expect(frame).toContain("b = 3");
      expect(frame).toContain("@1"); // the heap object id
    } finally {
      setup.dispose();
    }
  });

  test("a predict frame gates the machine state behind a prediction (engagement)", async () => {
    const setup = await mountInteractive(
      executionStepperPrefab,
      STEPPER,
      new ScriptedClient(),
      80,
      18,
    );
    try {
      const root = setup.renderer.root.getRenderable("execution-stepper");
      const onKey = (k: KeyEvent) => root?.onKeyDown?.(k);
      onKey(key("space")); // f1
      onKey(key("n")); // f2
      onKey(key("n")); // f3 — the predict frame
      await setup.renderOnce();
      let frame = setup.captureCharFrame();
      expect(frame).toContain("What does add return?"); // the predict prompt…
      expect(frame).toContain("predict ›"); // …with the input…
      expect(frame).not.toContain("s = 5"); // …and the stack still GATED
      // Type a prediction and commit → the gated machine state reveals.
      for (const ch of "5") onKey(key(ch));
      onKey(key("return"));
      await setup.renderOnce();
      frame = setup.captureCharFrame();
      expect(frame).toContain("s = 5"); // the gated stack is now shown
    } finally {
      setup.dispose();
    }
  });

  test("warm-resume restores the paged-to frame", async () => {
    const props: ExecutionStepperProps = { ...STEPPER, restore: { frame: 1 } };
    const setup = await mountInteractive(
      executionStepperPrefab,
      props,
      new ScriptedClient(),
      80,
      18,
    );
    try {
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("frame 2/3");
    } finally {
      setup.dispose();
    }
  });

  test("degrades to a mechanical markdown trace listing", () => {
    const md = stepperMarkdown(STEPPER);
    expect(md).toContain("**execution trace** (py)");
    expect(md).toContain("frame 1 — line 4");
    expect(md).toContain("add(a=2, b=3)");
    expect(md).toContain("> predict: What does add return?"); // the gated frame degrades honestly
    expect(md).not.toContain("- add(s=5)"); // the gated machine state is withheld
  });
});

// ── animation transport ────────────────────────────────────────────────────────────────────────
const TRANSPORT: AnimationTransportProps = {
  version: 1,
  scene: {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "step zero", role: "muted" }] },
    steps: [
      { name: "one", patch: [{ op: "replace", path: "/root/spans/0/text", value: "step one" }] },
      { name: "two", patch: [{ op: "replace", path: "/root/spans/0/text", value: "step two" }] },
    ],
  },
};

describe("animation transport", () => {
  test("base shows the scene at the base step with a scrub readout", async () => {
    const setup = await mountInteractive(
      animationTransportPrefab,
      TRANSPORT,
      new ScriptedClient(),
      70,
      12,
    );
    try {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("step zero");
      expect(frame).toContain("0/2"); // before any step
      expect(frame).toContain("[space] step"); // no autoplayMs → step affordance
    } finally {
      setup.dispose();
    }
  });

  test("stepping forward folds the wrapped scene and moves the scrub head", async () => {
    const setup = await mountInteractive(
      animationTransportPrefab,
      TRANSPORT,
      new ScriptedClient(),
      70,
      12,
    );
    try {
      const root = setup.renderer.root.getRenderable("animation-transport");
      root?.onKeyDown?.(key("right"));
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("step one"); // the body folded step 0
      expect(frame).toContain("1/2");
      // [n] must NOT step — it is reserved lesson-wide for "next part" on a completed activity, so
      // the transport leaves it unbound (the key-collision regression this pins).
      root?.onKeyDown?.(key("n"));
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("1/2"); // unchanged
      expect(setup.captureCharFrame()).toContain("[→] next  [←] back"); // footer names the arrows
    } finally {
      setup.dispose();
    }
  });

  test("autoplay is opt-in and toggled by space when a dwell is set", async () => {
    const props: AnimationTransportProps = { ...TRANSPORT, autoplayMs: 1000 };
    const setup = await mountInteractive(
      animationTransportPrefab,
      props,
      new ScriptedClient(),
      70,
      12,
    );
    try {
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("[space] play"); // not auto-running
      const root = setup.renderer.root.getRenderable("animation-transport");
      root?.onKeyDown?.(key("space"));
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("[space] pause");
      root?.onKeyDown?.(key("space")); // pause again so no timer survives the test
    } finally {
      setup.dispose();
    }
  });

  test("degrades to the wrapped scene's mechanical outline", () => {
    expect(transportMarkdown(TRANSPORT)).toContain("step zero");
  });

  // G3 — the engagement guarantee on the autoplay/scrub path. The transport's body is renderer-local
  // (no daemon gate on the prefab seam), so without this enforcement, paging/autoplay would fold past a
  // gate step and reveal the answer the learner was meant to predict. The transport halts FORWARD travel
  // at a gate step and never folds past it; backward travel is still free.
  const GATED_TRANSPORT: AnimationTransportProps = {
    version: 1,
    scene: {
      version: 1,
      root: { type: "text", id: "t", spans: [{ text: "intro" }] },
      steps: [
        { name: "setup", patch: [{ op: "replace", path: "/root/spans/0/text", value: "setup" }] },
        { name: "predict", patch: [], gate: { item: "predict-i" } },
        {
          name: "reveal",
          patch: [{ op: "replace", path: "/root/spans/0/text", value: "the answer" }],
        },
      ],
    },
  };

  test("manual paging HALTS at a gate step and never reveals the gated step (no daemon)", async () => {
    const setup = await mountInteractive(
      animationTransportPrefab,
      GATED_TRANSPORT,
      new ScriptedClient(),
      70,
      14,
    );
    try {
      const root = setup.renderer.root.getRenderable("animation-transport");
      root?.onKeyDown?.(key("right")); // -1 → 0 (setup), no gate
      root?.onKeyDown?.(key("right")); // 0 → 1 (onto the gate step), permitted
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("2/3");
      // Pressing forward again would fold past the gate — held: the position stays at 1, the checkpoint
      // notice shows, and the reveal text never appears.
      root?.onKeyDown?.(key("right"));
      await setup.renderOnce();
      const held = setup.captureCharFrame();
      expect(held).toContain("2/3"); // still on the gate step, not 3/3
      expect(held).toContain("checkpoint");
      expect(held).toContain("predict-i");
      expect(held).not.toContain("the answer"); // the gated reveal is NOT shown
      // Backward travel is always free, even across the gate.
      root?.onKeyDown?.(key("left"));
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("1/3");
    } finally {
      setup.dispose();
    }
  });

  test("autoplay halts at the gate step (never auto-runs past the prediction)", async () => {
    const props: AnimationTransportProps = { ...GATED_TRANSPORT, autoplayMs: 1 };
    const setup = await mountInteractive(
      animationTransportPrefab,
      props,
      new ScriptedClient(),
      70,
      14,
    );
    try {
      const root = setup.renderer.root.getRenderable("animation-transport");
      // Step onto the gate step, then start autoplay: the first tick must halt rather than reveal.
      root?.onKeyDown?.(key("right")); // → 0
      root?.onKeyDown?.(key("right")); // → 1 (gate step)
      root?.onKeyDown?.(key("space")); // play
      // Let the one scheduled tick fire (autoplayMs = 1ms), then assert it halted at the gate.
      await new Promise((r) => setTimeout(r, 20));
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("2/3"); // halted on the gate step
      expect(frame).toContain("checkpoint");
      expect(frame).not.toContain("the answer"); // never auto-revealed
      root?.onKeyDown?.(key("space")); // ensure no timer survives the test
    } finally {
      setup.dispose();
    }
  });
});

// ── manipulable parameter ──────────────────────────────────────────────────────────────────────
const MANIP: ManipulableParamProps = {
  version: 1,
  scene: {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "y = 1·x", role: "accent" }] },
  },
  params: [{ id: "k", label: "slope", min: 1, max: 3, step: 1, value: 1, unit: "×" }],
  bindings: [
    { param: "k", at: 2, patch: [{ op: "replace", path: "/root/spans/0/text", value: "y = 2·x" }] },
    { param: "k", at: 3, patch: [{ op: "replace", path: "/root/spans/0/text", value: "y = 3·x" }] },
  ],
};

describe("manipulable parameter", () => {
  test("base shows the slider and the bound scene at the seed value", async () => {
    const setup = await mountInteractive(
      manipulableParamPrefab,
      MANIP,
      new ScriptedClient(),
      70,
      14,
    );
    try {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("slope");
      expect(frame).toContain("y = 1·x"); // base scene (k=1 has no binding)
    } finally {
      setup.dispose();
    }
  });

  test("nudging the slider redraws the bound scene live", async () => {
    const setup = await mountInteractive(
      manipulableParamPrefab,
      MANIP,
      new ScriptedClient(),
      70,
      14,
    );
    try {
      const root = setup.renderer.root.getRenderable("manipulable-param");
      root?.onKeyDown?.(key("right")); // k: 1 → 2, fires the k@2 binding
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("y = 2·x"); // the bound redraw applied
      expect(frame).not.toContain("y = 1·x");
    } finally {
      setup.dispose();
    }
  });

  test("foldBindings composes matching bindings deterministically and clamps", () => {
    const at2 = foldBindings(MANIP, new Map([["k", 2]]));
    const root2 = at2.root;
    expect(root2.type === "text" && root2.spans[0]?.text).toBe("y = 2·x");
    // No binding at k=1 → the base scene unchanged.
    const at1 = foldBindings(MANIP, new Map([["k", 1]]));
    const root1 = at1.root;
    expect(root1.type === "text" && root1.spans[0]?.text).toBe("y = 1·x");
  });

  test("degrades to a slider readout plus the bound scene outline", () => {
    const md = manipulableMarkdown(MANIP, new Map([["k", 3]]));
    expect(md).toContain("slope: 3 ×");
    expect(md).toContain("range 1–3 step 1");
    expect(md).toContain("y = 3·x"); // the outline at the current position
  });
});

// ── manipulable cursor on the loss surface (G12) ─────────────────────────────────────────────────
// The promised "dot on the surface": a slider patches an embedded heatmap's `cursor`, so as the
// learner walks the step the ringed cell moves across the bowl toward the minimum. The walk DATA is a
// 3×3 loss bowl (center=1=darkest minimum); the cursor walks corner → edge → center as `step` goes
// 0→1→2. The marked cell rings as ◀ n ▶ so captureCharFrame (glyphs, not color) proves the move, and
// the same fold drives the outline floor (the bracketed cell), so the dot survives degradation too.
const LOSS_SURFACE = {
  type: "heatmap" as const,
  id: "loss",
  rowLabels: ["w-", "w0", "w+"],
  colLabels: ["b-", "b0", "b+"],
  values: [
    [9, 6, 9],
    [6, 1, 6],
    [9, 6, 9],
  ],
  cursor: { row: 0, col: 0 },
};

const CURSOR_MANIP: ManipulableParamProps = {
  version: 1,
  scene: { version: 1, root: LOSS_SURFACE },
  params: [{ id: "step", label: "gradient step", min: 0, max: 2, step: 1, value: 0 }],
  bindings: [
    // step 1 → edge cell (1,0); step 2 → the minimum (1,1). step 0 leaves the base cursor (0,0).
    {
      param: "step",
      at: 1,
      patch: [{ op: "replace", path: "/root/cursor", value: { row: 1, col: 0 } }],
    },
    {
      param: "step",
      at: 2,
      patch: [{ op: "replace", path: "/root/cursor", value: { row: 1, col: 1 } }],
    },
  ],
};

describe("manipulable cursor on the loss surface (G12)", () => {
  test("the base frame rings the seed cursor cell and shows the continue cue", async () => {
    const setup = await mountInteractive(
      manipulableParamPrefab,
      CURSOR_MANIP,
      new ScriptedClient(),
      72,
      16,
    );
    try {
      const frame = setup.captureCharFrame();
      expect(frame).toContain("◀   9▶"); // the ringed dot sits on the seed corner (0,0)=9 (4-wide value)
      expect(frame).toContain("explore, then [enter] to continue"); // the continue affordance (G11)
      expect(frame).toContain("[tab] message tutor");
      expect(frame).toMatchSnapshot();
    } finally {
      setup.dispose();
    }
  });

  test("nudging the slider walks the ringed cursor across the surface to the minimum", async () => {
    const setup = await mountInteractive(
      manipulableParamPrefab,
      CURSOR_MANIP,
      new ScriptedClient(),
      72,
      16,
    );
    try {
      const root = setup.renderer.root.getRenderable("manipulable-param");
      root?.onKeyDown?.(key("right")); // step 0 → 1: cursor (0,0) → (1,0)=6
      await setup.renderOnce();
      const mid = setup.captureCharFrame();
      expect(mid).toContain("◀   6▶"); // the dot moved to the edge
      expect(mid).not.toContain("◀   9▶"); // it left the corner
      root?.onKeyDown?.(key("right")); // step 1 → 2: cursor (1,0) → (1,1)=1 (the minimum)
      await setup.renderOnce();
      const end = setup.captureCharFrame();
      expect(end).toContain("◀   1▶"); // the dot reached the loss minimum (the bowl center)
      expect(end).toMatchSnapshot();
    } finally {
      setup.dispose();
    }
  });
});

// ── overview map ───────────────────────────────────────────────────────────────────────────────
const MAP: OverviewMapProps = {
  version: 1,
  title: "Rust ownership",
  nodes: [
    { id: "own", label: "Ownership" },
    { id: "borrow", label: "Borrowing" },
    { id: "life", label: "Lifetimes" },
  ],
  edges: [
    { from: "own", to: "borrow" },
    { from: "borrow", to: "life" },
  ],
  youAreHere: "own",
  plan: [
    { concept: "c-own", label: "Ownership", status: "in_progress" },
    { concept: "c-borrow", label: "Borrowing", status: "untouched" },
    { concept: "c-life", label: "Lifetimes", status: "untouched" },
  ],
};

describe("overview map", () => {
  test("base marks 'you are here' and renders the plan checklist", async () => {
    const setup = await mountInteractive(overviewMapPrefab, MAP, new ScriptedClient(), 60, 16);
    try {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Rust ownership");
      expect(frame).toContain("◉ Ownership"); // the you-are-here marker
      expect(frame).toContain("○ Borrowing");
      expect(frame).toContain("plan");
      expect(frame).toContain("▶ Ownership"); // in_progress glyph
    } finally {
      setup.dispose();
    }
  });

  test("moving the cursor (re-mount with a new youAreHere) moves the marker", async () => {
    const moved: OverviewMapProps = {
      ...MAP,
      youAreHere: "borrow",
      plan: [
        { concept: "c-own", label: "Ownership", status: "done" },
        { concept: "c-borrow", label: "Borrowing", status: "in_progress" },
        { concept: "c-life", label: "Lifetimes", status: "untouched" },
      ],
    };
    const setup = await mountInteractive(overviewMapPrefab, moved, new ScriptedClient(), 60, 16);
    try {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("◉ Borrowing"); // the marker moved
      expect(frame).toContain("○ Ownership"); // and left the previous node
      expect(frame).toContain("▣ Ownership"); // now done
    } finally {
      setup.dispose();
    }
  });

  test("degrades to a markdown map + checklist", () => {
    const md = mapMarkdown(MAP);
    expect(md).toContain("**Rust ownership**");
    expect(md).toContain("Ownership — you are here");
    expect(md).toContain("Ownership → Borrowing");
    expect(md).toContain("[~] Ownership"); // in_progress
    expect(md).toContain("[ ] Borrowing"); // untouched
  });
});

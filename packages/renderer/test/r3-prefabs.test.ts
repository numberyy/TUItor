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
      root?.onKeyDown?.(key("n"));
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("step one"); // the body folded step 0
      expect(frame).toContain("1/2");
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

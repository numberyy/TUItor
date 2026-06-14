import { describe, expect, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import type {
  AnimationTransportProps,
  ExecutionStepperProps,
  ManipulableParamProps,
} from "@tuitor/schemas";
import { animationTransportPrefab } from "../src/prefabs/animation-transport";
import {
  cueLine,
  DEFAULT_EXPLORATORY_CUE,
  exploratoryCue,
  MESSAGE_TUTOR_HINT,
} from "../src/prefabs/cue";
import { executionStepperPrefab } from "../src/prefabs/execution-stepper";
import { flashcardPrefab } from "../src/prefabs/flashcard";
import { manipulableParamPrefab } from "../src/prefabs/manipulable-param";
import { quizPrefab } from "../src/prefabs/quiz";
import { mountInteractive, ScriptedClient, setupRenderer } from "./helpers";

// G10 / slice I1 — the advancement cue + reachable input (the felt-stuck core). Every interactive
// widget shows a consistent cue, and the "message your tutor" affordance ([tab]) stays discoverable
// while a widget holds focus. The three EXPLORATORY widgets (manipulable-param / animation-transport /
// execution-stepper) advance by an explicit [enter] continue that emits a widget_continue wake (the
// G11 advance path). These tests assert the cue text per widget model and that the continue wake fires
// once, through the live driver's onContinue closure (the same emitEvent path quiz uses).

function key(name: string, mods: Partial<KeyEvent> = {}): KeyEvent {
  return { name, ctrl: false, meta: false, shift: false, ...mods } as KeyEvent;
}

const HINTS = [
  { level: 1, text: "first nudge" },
  { level: 2, text: "narrower" },
  { level: 3, text: "worked fragment" },
];

describe("cue vocabulary", () => {
  test("exploratoryCue defaults to the renderer cue and honors an override", () => {
    expect(exploratoryCue()).toBe(DEFAULT_EXPLORATORY_CUE);
    expect(exploratoryCue("drag both sliders, then [enter] to continue")).toBe(
      "drag both sliders, then [enter] to continue",
    );
  });

  test("cueLine always carries the message-tutor affordance", () => {
    const text = cueLine("[space] step")
      .chunks.map((c) => c.text)
      .join("");
    expect(text).toContain("[space] step");
    expect(text).toContain(MESSAGE_TUTOR_HINT);
  });
});

const MANIP: ManipulableParamProps = {
  version: 1,
  scene: {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "y = 1·x", role: "accent" }] },
  },
  params: [{ id: "k", label: "slope", min: 1, max: 3, step: 1, value: 1, unit: "×" }],
  bindings: [],
};

const TRANSPORT: AnimationTransportProps = {
  version: 1,
  scene: {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "frame", role: "accent" }] },
    steps: [
      { name: "s0", patch: [] },
      { name: "s1", patch: [] },
    ],
  },
};

const STEPPER: ExecutionStepperProps = {
  version: 1,
  language: "py",
  source: ["x = 1", "y = 2"].join("\n"),
  frames: [
    { currentLine: 1, stack: [{ func: "<module>", vars: [] }] },
    { currentLine: 2, stack: [{ func: "<module>", vars: [{ name: "x", value: "1" }] }] },
  ],
};

describe("exploratory widgets show the continue + message-tutor cue", () => {
  test("manipulable-param shows the default exploratory cue + [tab] message tutor", async () => {
    const setup = await mountInteractive(
      manipulableParamPrefab,
      MANIP,
      new ScriptedClient(),
      80,
      14,
    );
    try {
      const frame = setup.captureCharFrame();
      expect(frame).toContain("explore, then [enter] to continue");
      expect(frame).toContain("[tab] message tutor");
    } finally {
      setup.dispose();
    }
  });

  test("manipulable-param honors a per-widget continueCue override", async () => {
    const setup = await mountInteractive(
      manipulableParamPrefab,
      { ...MANIP, continueCue: "drag the slope, then [enter] to continue" },
      new ScriptedClient(),
      80,
      14,
    );
    try {
      const frame = setup.captureCharFrame();
      expect(frame).toContain("drag the slope, then [enter] to continue");
      expect(frame).not.toContain("explore, then [enter] to continue");
      expect(frame).toContain("[tab] message tutor");
    } finally {
      setup.dispose();
    }
  });

  test("animation-transport shows the exploratory cue + [tab] message tutor", async () => {
    const setup = await mountInteractive(
      animationTransportPrefab,
      TRANSPORT,
      new ScriptedClient(),
      80,
      14,
    );
    try {
      const frame = setup.captureCharFrame();
      expect(frame).toContain("explore, then [enter] to continue");
      expect(frame).toContain("[tab] message tutor");
    } finally {
      setup.dispose();
    }
  });

  test("execution-stepper shows the exploratory cue + [tab] message tutor", async () => {
    const setup = await mountInteractive(
      executionStepperPrefab,
      STEPPER,
      new ScriptedClient(),
      80,
      18,
    );
    try {
      const frame = setup.captureCharFrame();
      expect(frame).toContain("explore, then [enter] to continue");
      expect(frame).toContain("[tab] message tutor");
    } finally {
      setup.dispose();
    }
  });
});

describe("auto-advance widgets keep the message-tutor affordance discoverable", () => {
  test("quiz cue carries [tab] message tutor", async () => {
    const setup = await mountInteractive(
      quizPrefab,
      {
        item: "i",
        activity: "a",
        prompt: "2+2?",
        context: "lesson" as const,
        hints: HINTS,
        mode: { format: "mcq" as const, options: ["3", "4"], answerIndex: 1 },
      },
      new ScriptedClient(),
      80,
      14,
    );
    try {
      expect(setup.captureCharFrame()).toContain("[tab] message tutor");
    } finally {
      setup.dispose();
    }
  });

  test("flashcard cue carries [tab] message tutor", async () => {
    const setup = await mountInteractive(
      flashcardPrefab,
      {
        item: "i",
        activity: "a",
        front: "front",
        back: "back",
        context: "lesson" as const,
        hints: HINTS,
      },
      new ScriptedClient(),
      80,
      14,
    );
    try {
      expect(setup.captureCharFrame()).toContain("[tab] message tutor");
    } finally {
      setup.dispose();
    }
  });
});

describe("explicit continue emits a widget_continue wake (G11)", () => {
  // The exploratory prefabs call the live driver's onContinue closure on the learner's explicit
  // [enter]; the closure is what emits widget_continue (with handle + clock the driver owns). Here we
  // pass a spy directly to def.mount, exactly as Shell.mount → registry → the live driver thread it.
  test("manipulable-param [enter] fires onContinue once (idempotent on repeat)", async () => {
    const setup = await setupRenderer(80, 14);
    let fired = 0;
    const root = manipulableParamPrefab.mount({
      ctx: setup.renderer,
      props: MANIP,
      client: new ScriptedClient(),
      onContinue: () => {
        fired += 1;
      },
    });
    setup.renderer.root.add(root);
    await setup.renderOnce();
    root.onKeyDown?.(key("return"));
    root.onKeyDown?.(key("return"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });

  test("animation-transport [enter] fires onContinue once", async () => {
    const setup = await setupRenderer(80, 14);
    let fired = 0;
    const root = animationTransportPrefab.mount({
      ctx: setup.renderer,
      props: TRANSPORT,
      client: new ScriptedClient(),
      onContinue: () => {
        fired += 1;
      },
    });
    setup.renderer.root.add(root);
    await setup.renderOnce();
    root.onKeyDown?.(key("return"));
    root.onKeyDown?.(key("return"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });

  test("execution-stepper continues only at the last frame, once", async () => {
    const setup = await setupRenderer(80, 18);
    let fired = 0;
    const root = executionStepperPrefab.mount({
      ctx: setup.renderer,
      props: STEPPER,
      client: new ScriptedClient(),
      onContinue: () => {
        fired += 1;
      },
    });
    setup.renderer.root.add(root);
    await setup.renderOnce();
    // At the base (before any frame) [enter] is not a continue — there is nowhere to continue from yet.
    root.onKeyDown?.(key("return"));
    expect(fired).toBe(0);
    // Step to the last frame, then [enter] continues, once.
    root.onKeyDown?.(key("space")); // → frame 0
    root.onKeyDown?.(key("space")); // → frame 1 (last)
    root.onKeyDown?.(key("return"));
    root.onKeyDown?.(key("return"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });
});

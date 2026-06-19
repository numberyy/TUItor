import { describe, expect, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import type {
  AnimationTransportProps,
  ExecutionStepperProps,
  ManipulableParamProps,
  RunResult,
} from "@tuitor/schemas";
import { animationTransportPrefab } from "../src/prefabs/animation-transport";
import {
  cueLine,
  DEFAULT_EXPLORATORY_CUE,
  doneCue,
  exploratoryCue,
  MESSAGE_TUTOR_HINT,
  NEXT_PART_CUE,
} from "../src/prefabs/cue";
import { editorPrefab } from "../src/prefabs/editor";
import { executionStepperPrefab } from "../src/prefabs/execution-stepper";
import { exitTicketPrefab } from "../src/prefabs/exitticket";
import { explainBackPrefab } from "../src/prefabs/explainback";
import { flashcardPrefab } from "../src/prefabs/flashcard";
import { manipulableParamPrefab } from "../src/prefabs/manipulable-param";
import { quizPrefab } from "../src/prefabs/quiz";
import { workedExamplePrefab } from "../src/prefabs/worked-example";
import { mountInteractive, ScriptedClient, settle, setupRenderer } from "./helpers";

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

  test("doneCue carries the next-part affordance AND the message-tutor affordance", () => {
    const text = doneCue()
      .chunks.map((c) => c.text)
      .join("");
    expect(text).toContain(NEXT_PART_CUE); // "[n] next part" — the forward move
    expect(text).toContain(MESSAGE_TUTOR_HINT); // …and the tutor stays reachable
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

  test("execution-stepper: [n] at the last frame is next-part (continues once); mid-trace [n] still steps", async () => {
    const setup = await setupRenderer(80, 18);
    let fired = 0;
    const stepper = executionStepperPrefab.mount({
      ctx: setup.renderer,
      props: STEPPER,
      client: new ScriptedClient(),
      onContinue: () => {
        fired += 1;
      },
    }) as unknown as { onKeyDown?: (k: KeyEvent) => void; frame: number };
    setup.renderer.root.add(stepper as never);
    await setup.renderOnce();
    // Mid-trace [n] STEPS forward (it is the nav key), it does not continue: from base → frame 0.
    stepper.onKeyDown?.(key("n"));
    expect(stepper.frame).toBe(0);
    expect(fired).toBe(0);
    // [n] again steps to the last frame (frame 1) — still a step, not a continue.
    stepper.onKeyDown?.(key("n"));
    expect(stepper.frame).toBe(1);
    expect(fired).toBe(0);
    // At the last frame, [n] is now "next part" — it continues once (idempotent on repeat).
    stepper.onKeyDown?.(key("n"));
    stepper.onKeyDown?.(key("n"));
    expect(fired).toBe(1);
    expect(stepper.frame).toBe(1); // still the last frame — [n] continued, it did not clamp-step
    setup.renderer.destroy();
  });
});

// The forward affordance (felt-stuck core) — a "[n] next part" cue + key in every GRADED prefab's
// terminal state, NEVER before completion (reveal-requires-attempt + encode-before-test stay intact). Each
// triad asserts: the PRE-DONE frame has no "[n] next part"; the DONE frame DOES; and pressing [n] calls the
// onContinue the widget receives exactly once when done (and ZERO times before done). Driven through each
// widget's own onKeyDown, exactly as the live host routes keys to the focused widget.

const RUN_OK: RunResult = {
  version: 1,
  ok: true,
  output: "42",
  value: "42",
  truncated: false,
  provenance: { sessionId: "s", tainted: false },
};

const QUIZ_MCQ = {
  item: "i",
  activity: "a",
  prompt: "2+2?",
  context: "lesson" as const,
  hints: HINTS,
  mode: { format: "mcq" as const, options: ["3", "4"], answerIndex: 1 },
};

describe("graded widgets surface [n] next part only once complete", () => {
  test("worked-example: no [n] mid-walk; [n] in the done state; [n] continues once (not before)", async () => {
    const setup = await setupRenderer(80, 16);
    let fired = 0;
    const props = {
      item: "we",
      activity: "a",
      context: "lesson" as const,
      hints: HINTS,
      prompt: "walk it",
      steps: [{ content: "step one" }, { content: "step two" }],
    };
    const we = workedExamplePrefab.mount({
      ctx: setup.renderer,
      props,
      client: new ScriptedClient(),
      onContinue: () => {
        fired += 1;
      },
    });
    setup.renderer.root.add(we);
    await setup.renderOnce();
    // Base / mid-walk: no next-part affordance, and [n] does NOT continue.
    expect(setup.captureCharFrame()).not.toContain(NEXT_PART_CUE);
    we.onKeyDown?.(key("n"));
    expect(fired).toBe(0);
    // Walk to the end: [space] start → step1 → step2 → done.
    we.onKeyDown?.(key("space"));
    we.onKeyDown?.(key("space"));
    we.onKeyDown?.(key("space"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(NEXT_PART_CUE);
    // [n] in the done state continues once, idempotent on repeat.
    we.onKeyDown?.(key("n"));
    we.onKeyDown?.(key("n"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });

  test("quiz mcq: no [n] before submit; [n] after submit; [n] continues once (not before)", async () => {
    const setup = await setupRenderer(80, 16);
    let fired = 0;
    const quiz = quizPrefab.mount({
      ctx: setup.renderer,
      props: QUIZ_MCQ,
      client: new ScriptedClient(),
      onContinue: () => {
        fired += 1;
      },
    });
    setup.renderer.root.add(quiz);
    await setup.renderOnce();
    // Un-attempted: no next-part affordance, and [n] does NOT advance (reveal-requires-attempt guard).
    expect(setup.captureCharFrame()).not.toContain(NEXT_PART_CUE);
    quiz.onKeyDown?.(key("n"));
    await settle();
    expect(fired).toBe(0);
    // Submit (records the MCQ attempt) → the done state shows the affordance.
    quiz.onKeyDown?.(key("return"));
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(NEXT_PART_CUE);
    // [n] now advances once, idempotent on repeat.
    quiz.onKeyDown?.(key("n"));
    quiz.onKeyDown?.(key("n"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });

  test("quiz short-answer: no [n] in the reveal-pending self-grade window; [n] only after self-grade", async () => {
    const setup = await setupRenderer(80, 16);
    let fired = 0;
    const quiz = quizPrefab.mount({
      ctx: setup.renderer,
      props: { ...QUIZ_MCQ, item: "sa", mode: { format: "short" as const } },
      client: new ScriptedClient(),
      onContinue: () => {
        fired += 1;
      },
    });
    setup.renderer.root.add(quiz);
    await setup.renderOnce();
    // Type an answer and submit — this opens the awaitingSelfGrade window (answer revealed, NO attempt
    // recorded yet). The forward affordance must NOT appear, and [n] must be inert there.
    quiz.onKeyDown?.(key("c"));
    quiz.onKeyDown?.(key("return"));
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain(NEXT_PART_CUE);
    quiz.onKeyDown?.(key("n"));
    await settle();
    expect(fired).toBe(0);
    // Self-grade ([2] got it) records the attempt → now the affordance shows and [n] advances.
    quiz.onKeyDown?.(key("2"));
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(NEXT_PART_CUE);
    quiz.onKeyDown?.(key("n"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });

  test("flashcard: no [n] on the front; [n] after grade; [n] continues once (not before)", async () => {
    const setup = await setupRenderer(80, 16);
    let fired = 0;
    const card = flashcardPrefab.mount({
      ctx: setup.renderer,
      props: {
        item: "f",
        activity: "a",
        front: "front",
        back: "back",
        context: "lesson",
        hints: HINTS,
      },
      client: new ScriptedClient(),
      onContinue: () => {
        fired += 1;
      },
    });
    setup.renderer.root.add(card);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain(NEXT_PART_CUE);
    card.onKeyDown?.(key("n"));
    await settle();
    expect(fired).toBe(0);
    // Flip ([space]) then grade ([3] good) → the done state shows the affordance.
    card.onKeyDown?.(key("space"));
    card.onKeyDown?.(key("3"));
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(NEXT_PART_CUE);
    card.onKeyDown?.(key("n"));
    card.onKeyDown?.(key("n"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });

  test("editor: no [n] before submit; [n] after a graded submit; [n] continues once (not before)", async () => {
    const setup = await setupRenderer(80, 18);
    let fired = 0;
    const client = new ScriptedClient([
      { method: "gradeCodeAttempt", reply: { ok: { correct: true, run: RUN_OK } } },
    ]);
    const editor = editorPrefab.mount({
      ctx: setup.renderer,
      props: {
        item: "e",
        activity: "a",
        prompt: "predict",
        context: "lesson",
        hints: HINTS,
        shape: "predict_output",
        source: "console.log(42)",
        language: "js",
      },
      client,
      onContinue: () => {
        fired += 1;
      },
    }) as unknown as { editor: { onKeyDown?: (k: KeyEvent) => void } };
    setup.renderer.root.add(editor as never);
    await setup.renderOnce();
    // The editor's keys land on its TEXTAREA's onKeyDown (the host box is never focused). Pre-submit:
    // no affordance, and a plain [n] does NOT advance (it would type into the editor instead).
    expect(setup.captureCharFrame()).not.toContain(NEXT_PART_CUE);
    editor.editor.onKeyDown?.(key("n"));
    await settle();
    expect(fired).toBe(0);
    // ctrl-s submits → graded → the done state shows the affordance.
    editor.editor.onKeyDown?.(key("s", { ctrl: true }));
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(NEXT_PART_CUE);
    // Now a plain [n] continues once (and preventDefault stops the textarea insert).
    editor.editor.onKeyDown?.(key("n"));
    editor.editor.onKeyDown?.(key("n"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });

  test("exit-ticket: no [n] before finish; [n] after finish; [n] continues once (not before)", async () => {
    const setup = await setupRenderer(80, 16);
    let fired = 0;
    const client = new ScriptedClient([{ method: "record", reply: { ok: { recorded: true } } }]);
    const ticket = exitTicketPrefab.mount({
      ctx: setup.renderer,
      props: { session: "s", items: [{ item: "i1", prompt: "recall one" }] },
      client,
      onContinue: () => {
        fired += 1;
      },
    });
    setup.renderer.root.add(ticket);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain(NEXT_PART_CUE);
    ticket.onKeyDown?.(key("n"));
    await settle();
    expect(fired).toBe(0);
    // [enter] finishes (records exit_ticket_completed) → the done state shows the affordance.
    ticket.onKeyDown?.(key("return"));
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(NEXT_PART_CUE);
    ticket.onKeyDown?.(key("n"));
    ticket.onKeyDown?.(key("n"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });

  test("explain-back: no [n] before self-grade; [n] after; [n] continues once (not before)", async () => {
    const setup = await setupRenderer(80, 16);
    let fired = 0;
    const client = new ScriptedClient([
      { method: "judgeSelfGrade", reply: { ok: { graded: true } } },
    ]);
    const eb = explainBackPrefab.mount({
      ctx: setup.renderer,
      props: {
        verdictId: 7,
        prompt: "explain it",
        response: "my explanation",
        notes: "close but",
        misconceptions: [],
      },
      client,
      onContinue: () => {
        fired += 1;
      },
    });
    setup.renderer.root.add(eb);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain(NEXT_PART_CUE);
    eb.onKeyDown?.(key("n"));
    await settle();
    expect(fired).toBe(0);
    // [2] got it self-grades (records the attempt) → the done state shows the affordance.
    eb.onKeyDown?.(key("2"));
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(NEXT_PART_CUE);
    eb.onKeyDown?.(key("n"));
    eb.onKeyDown?.(key("n"));
    expect(fired).toBe(1);
    setup.renderer.destroy();
  });
});

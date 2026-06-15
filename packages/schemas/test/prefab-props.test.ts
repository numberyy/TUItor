import { describe, expect, test } from "bun:test";
import {
  AnimationTransportProps,
  ExecutionStepperProps,
  ManipulableParamProps,
  OverviewMapProps,
  PREFAB_PROPS_SCHEMAS,
  QuizProps,
  type Scene,
} from "@tuitor/schemas";

// New canvas-prefab props (adaptive-canvas scope §4). Each is `.strict()` (no stray geometry), has a
// version literal, and carries a warm-resume restore block. These pin the shapes the renderer registry
// and the agent tool layer both bind to.

const SCENE: Scene = {
  version: 1,
  root: { type: "text", id: "t", spans: [{ text: "hi" }] },
};

describe("execution stepper — frames of stack/heap/vars/currentLine", () => {
  const base = {
    version: 1,
    source: "def f(x):\n  return x + 1",
    language: "python",
    frames: [
      {
        currentLine: 2,
        stack: [{ func: "f", vars: [{ name: "x", value: "3" }] }],
        heap: [{ id: "@1", kind: "list", fields: [{ name: "0", value: "3" }] }],
        note: "entering f",
        predict: { predictPrompt: "what does this return?" },
      },
    ],
  };
  test("a one-frame stepper parses", () => {
    expect(ExecutionStepperProps.safeParse(base).success).toBe(true);
  });
  test("at least one frame is required", () => {
    expect(ExecutionStepperProps.safeParse({ ...base, frames: [] }).success).toBe(false);
  });
  test("currentLine must be 1-based positive", () => {
    expect(
      ExecutionStepperProps.safeParse({
        ...base,
        frames: [{ currentLine: 0, stack: [] }],
      }).success,
    ).toBe(false);
  });
  test("an unknown field is refused (strict)", () => {
    expect(ExecutionStepperProps.safeParse({ ...base, fps: 30 }).success).toBe(false);
  });
  test("restore re-seeds the paged frame (-1 = base)", () => {
    expect(
      ExecutionStepperProps.safeParse({ ...base, restore: { frame: -1, prediction: "x+1" } })
        .success,
    ).toBe(true);
  });
  test("a restore frame below -1 is refused", () => {
    expect(ExecutionStepperProps.safeParse({ ...base, restore: { frame: -2 } }).success).toBe(
      false,
    );
  });
});

describe("animation transport — wraps a Scene with learner-paced steps", () => {
  const base = { version: 1, scene: SCENE, autoplayMs: 800, scrubbable: true };
  test("a transport over a scene parses", () => {
    expect(AnimationTransportProps.safeParse(base).success).toBe(true);
  });
  test("autoplayMs is optional (step-only)", () => {
    expect(AnimationTransportProps.safeParse({ version: 1, scene: SCENE }).success).toBe(true);
  });
  test("autoplayMs: 0 is accepted as step-only (the natural 'off' the transport already honors)", () => {
    expect(AnimationTransportProps.safeParse({ ...base, autoplayMs: 0 }).success).toBe(true);
  });
  test("a negative autoplayMs is refused", () => {
    expect(AnimationTransportProps.safeParse({ ...base, autoplayMs: -1 }).success).toBe(false);
  });
  test("an invalid wrapped scene is refused (the Scene schema still applies)", () => {
    expect(
      AnimationTransportProps.safeParse({ version: 1, scene: { version: 2, root: SCENE.root } })
        .success,
    ).toBe(false);
  });
});

describe("manipulable parameter — sliders bound to a redraw", () => {
  const base = {
    version: 1,
    scene: SCENE,
    params: [{ id: "lr", label: "learning rate", min: 0, max: 1, step: 0.1, value: 0.3 }],
    bindings: [
      { param: "lr", at: 0.1, patch: [{ op: "replace", path: "/root/id", value: "lr-01" }] },
    ],
  };
  test("a slider with a binding parses", () => {
    expect(ManipulableParamProps.safeParse(base).success).toBe(true);
  });
  test("at least one parameter is required", () => {
    expect(ManipulableParamProps.safeParse({ ...base, params: [] }).success).toBe(false);
  });
  test("a non-positive step is refused", () => {
    expect(
      ManipulableParamProps.safeParse({
        ...base,
        params: [{ id: "lr", label: "lr", min: 0, max: 1, step: 0, value: 0 }],
      }).success,
    ).toBe(false);
  });
  test("restore re-seeds last positions", () => {
    expect(
      ManipulableParamProps.safeParse({ ...base, restore: { values: [{ id: "lr", value: 0.5 }] } })
        .success,
    ).toBe(true);
  });
  test("an optional continueCue override parses (G10); absent ⇒ renderer default", () => {
    expect(ManipulableParamProps.safeParse(base).data?.continueCue).toBeUndefined();
    expect(
      ManipulableParamProps.parse({ ...base, continueCue: "drag both, then [enter] to continue" })
        .continueCue,
    ).toBe("drag both, then [enter] to continue");
  });
  test("an empty continueCue is refused (a cue must read)", () => {
    expect(ManipulableParamProps.safeParse({ ...base, continueCue: "" }).success).toBe(false);
  });
});

describe("persistent overview / map — you-are-here + plan checklist", () => {
  const base = {
    version: 1,
    title: "Gradient Descent",
    nodes: [
      { id: "c1", label: "Derivatives", state: "dim" },
      { id: "c2", label: "The update rule", state: "highlight" },
    ],
    edges: [{ from: "c1", to: "c2" }],
    youAreHere: "c2",
    plan: [
      { concept: "c1", label: "Derivatives", status: "done" },
      { concept: "c2", label: "The update rule", status: "in_progress" },
    ],
  };
  test("a map with a marker and a checklist parses", () => {
    expect(OverviewMapProps.safeParse(base).success).toBe(true);
  });
  test("youAreHere and plan are optional (a bare map is valid)", () => {
    expect(OverviewMapProps.safeParse({ version: 1, nodes: [], edges: [] }).success).toBe(true);
  });
  test("an unknown plan status is refused (mirrors SyllabusStatus)", () => {
    expect(
      OverviewMapProps.safeParse({
        ...base,
        plan: [{ concept: "c1", label: "x", status: "skipped" }],
      }).success,
    ).toBe(false);
  });
  test("a geometry field on a map node is refused (strict)", () => {
    expect(
      OverviewMapProps.safeParse({
        version: 1,
        nodes: [{ id: "c1", label: "x", x: 4 }],
        edges: [],
      }).success,
    ).toBe(false);
  });
});

// PREFAB_PROPS_SCHEMAS — the single source of truth for prefab props (mount-props validation). The
// daemon validates a `{kind:"prefab"}` mount's props against this map before any pedagogy precondition
// runs; the renderer's registry sources its props column from the SAME objects (a renderer-side test
// asserts object-identity + that the keys equal the registry's PREFAB_NAMES). This guards the map'
// shape from the schema side: the exact name set is frozen here, so a prefab added/removed on one side
// only trips a test rather than silently re-opening the daemon/renderer divergence this closes.
describe("PREFAB_PROPS_SCHEMAS — the single source of truth for prefab props", () => {
  // The exact catalog the renderer's PREFAB_NAMES mirrors (the renderer test asserts the equality; this
  // freezes the set from the schema side so the map cannot silently grow or shrink).
  const EXPECTED = [
    "markdown",
    "quiz",
    "flashcard",
    "editor",
    "ratify",
    "statusbar",
    "exitticket",
    "output",
    "scene",
    "hint",
    "explain-back",
    "worked-example",
    "execution-stepper",
    "animation-transport",
    "manipulable-param",
    "overview-map",
  ];

  test("the map covers exactly the known prefab names (no one-sided addition)", () => {
    expect(new Set(Object.keys(PREFAB_PROPS_SCHEMAS))).toEqual(new Set(EXPECTED));
  });

  test("every entry is a usable Zod schema with safeParse", () => {
    for (const name of EXPECTED) {
      const schema = PREFAB_PROPS_SCHEMAS[name];
      expect(schema).toBeDefined();
      expect(typeof schema?.safeParse).toBe("function");
    }
  });

  test("the map's quiz schema IS the exported QuizProps (one object, not a copy)", () => {
    expect(PREFAB_PROPS_SCHEMAS.quiz).toBe(QuizProps);
  });

  test("a valid quiz parses; one missing its prompt fails, naming the field", () => {
    const valid = {
      item: "i1",
      activity: "a1",
      prompt: "p",
      context: "lesson",
      hints: [
        { level: 1, text: "h1" },
        { level: 2, text: "h2" },
        { level: 3, text: "h3" },
      ],
      mode: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
    };
    expect(PREFAB_PROPS_SCHEMAS.quiz?.safeParse(valid).success).toBe(true);
    const { prompt: _drop, ...noPrompt } = valid;
    const r = PREFAB_PROPS_SCHEMAS.quiz?.safeParse(noPrompt);
    expect(r?.success).toBe(false);
    if (r && !r.success) expect(JSON.stringify(r.error.issues)).toContain("prompt");
  });
});

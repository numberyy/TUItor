import { describe, expect, test } from "bun:test";
import {
  AnimationTransportProps,
  ExecutionStepperProps,
  ManipulableParamProps,
  OverviewMapProps,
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
  test("a non-positive autoplayMs is refused", () => {
    expect(AnimationTransportProps.safeParse({ ...base, autoplayMs: 0 }).success).toBe(false);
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

import { describe, expect, test } from "bun:test";
import {
  WORKED_EXAMPLE_VERSION,
  WorkedExampleProps,
  type WorkedExampleProps as WorkedExamplePropsType,
  WorkedExampleStep,
} from "@tuitor/schemas";

// Worked-example / step-reveal props depth (audit P0-2). The first interactive ENCODING prefab:
// a guided example whose path of least resistance is study-then-predict. The schema must accept a
// plain study step and a predict-gated step, require at least one step, and (additively) carry the
// warm-resume restore state. The standard attempt fields are composed in the renderer registry, not
// here, so this schema owns only the worked-example-specific shape.

describe("WorkedExampleStep — a plain study step or a predict-gated one", () => {
  test("a plain study step (no predict gate) parses", () => {
    const step = { content: "A sorted array of 7 numbers; the midpoint is index 3." };
    expect(WorkedExampleStep.parse(step)).toEqual(step);
  });

  test("a predict-gated step carries the predict prompt", () => {
    const step = {
      content: "19 > 11, so the lower half is discarded.",
      predict: { predictPrompt: "Where does the next midpoint land?" },
    };
    expect(WorkedExampleStep.parse(step)).toEqual(step);
  });

  test("a step missing its content is refused", () => {
    expect(WorkedExampleStep.safeParse({ predict: { predictPrompt: "?" } }).success).toBe(false);
  });
});

describe("WorkedExampleProps — the guided-example prefab props", () => {
  const PROPS: WorkedExamplePropsType = {
    version: WORKED_EXAMPLE_VERSION,
    prompt: "Watch binary search narrow a sorted range.",
    steps: [
      { content: "index: 0..6, target = 19." },
      {
        content: "midpoint at index 3 holds 11; 19 > 11.",
        predict: { predictPrompt: "Which half survives?" },
      },
    ],
  };

  test("a worked example with study + predict steps round-trips", () => {
    expect(WorkedExampleProps.parse(PROPS)).toEqual(PROPS);
  });

  test("the warm-resume restore (step + in-progress prediction) is additive", () => {
    const withRestore = { ...PROPS, restore: { step: 1, prediction: "the upper half" } };
    expect(WorkedExampleProps.parse(withRestore)).toEqual(withRestore);
    // -1 is the base state (before any step), mirroring the Scene base-step convention.
    expect(WorkedExampleProps.safeParse({ ...PROPS, restore: { step: -1 } }).success).toBe(true);
    expect(WorkedExampleProps.safeParse({ ...PROPS, restore: { step: -2 } }).success).toBe(false);
  });

  test("a worked example with no steps is refused (must teach something)", () => {
    expect(WorkedExampleProps.safeParse({ ...PROPS, steps: [] }).success).toBe(false);
  });

  test("a stale version literal is refused (versioned, additive)", () => {
    expect(
      WorkedExampleProps.safeParse({ ...PROPS, version: WORKED_EXAMPLE_VERSION + 1 }).success,
    ).toBe(false);
  });
});

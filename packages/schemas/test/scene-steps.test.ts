import { describe, expect, test } from "bun:test";
import {
  applyScenePatch,
  type Scene,
  Scene as SceneSchema,
  sceneAtStep,
  sceneTextOutline,
} from "@tuitor/schemas";

// Scene steps and the cumulative fold (plans/09 §steps and gates). A step's patch applies from
// the PREVIOUS step's state; `sceneAtStep` folds 0..index over the base scene. Base-state
// convention: index -1 is *before any step*. Gate enforcement is the Registrar's; the schema
// only carries the reference, and the text outline withholds content past an unattempted gate.

const STEPPED: Scene = {
  version: 1,
  root: { type: "text", id: "t", spans: [{ text: "a" }] },
  steps: [
    { name: "to-b", patch: [{ op: "replace", path: "/root/spans/0/text", value: "b" }] },
    { name: "to-c", patch: [{ op: "replace", path: "/root/spans/0/text", value: "c" }] },
  ],
};

function spanText(s: Scene): string {
  return s.root.type === "text" ? (s.root.spans[0]?.text ?? "") : "?";
}

describe("Step schema", () => {
  test("a scene with steps round-trips", () => {
    expect(SceneSchema.parse(STEPPED)).toEqual(STEPPED);
  });

  test("a gate step references an Item", () => {
    const s = {
      version: 1,
      root: { type: "text", id: "t", spans: [{ text: "a" }] },
      steps: [{ name: "predict", patch: [], gate: { item: "i1" } }],
    };
    expect(SceneSchema.safeParse(s).success).toBe(true);
  });

  test("a step with an unknown field is refused", () => {
    const s = {
      version: 1,
      root: { type: "text", id: "t", spans: [] },
      steps: [{ name: "x", patch: [], delayMs: 100 }],
    };
    expect(SceneSchema.safeParse(s).success).toBe(false);
  });

  test("a gate with an extra field is refused (strict shape)", () => {
    const s = {
      version: 1,
      root: { type: "text", id: "t", spans: [] },
      steps: [{ name: "x", patch: [], gate: { item: "i1", auto: true } }],
    };
    expect(SceneSchema.safeParse(s).success).toBe(false);
  });

  test("steps is optional (a stepless scene still parses)", () => {
    expect(
      SceneSchema.safeParse({ version: 1, root: { type: "text", id: "t", spans: [] } }).success,
    ).toBe(true);
  });
});

describe("sceneAtStep — cumulative fold", () => {
  test("index -1 is the base state, before any step", () => {
    const r = sceneAtStep(STEPPED, -1);
    expect(r.ok && spanText(r.value)).toBe("a");
  });

  test("a base-state fold drops the steps array (the rendered tree carries no steps)", () => {
    const r = sceneAtStep(STEPPED, -1);
    expect(r.ok && r.value.steps).toBeUndefined();
  });

  test("index 0 applies the first step's patch", () => {
    const r = sceneAtStep(STEPPED, 0);
    expect(r.ok && spanText(r.value)).toBe("b");
  });

  test("index 1 folds both patches cumulatively (each from the prior state)", () => {
    const r = sceneAtStep(STEPPED, 1);
    expect(r.ok && spanText(r.value)).toBe("c");
  });

  test("a scene with no steps folds to itself at -1 and errors at 0", () => {
    const flat: Scene = { version: 1, root: { type: "text", id: "t", spans: [{ text: "a" }] } };
    expect(sceneAtStep(flat, -1).ok).toBe(true);
    expect(sceneAtStep(flat, 0).ok).toBe(false);
  });

  test("an index past the last step is an out-of-range error, never a clamp", () => {
    const r = sceneAtStep(STEPPED, 2);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("out of range");
  });

  test("a step whose patch fails mid-fold errors (not a partial tree)", () => {
    const bad: Scene = {
      version: 1,
      root: { type: "text", id: "t", spans: [{ text: "a" }] },
      steps: [
        { name: "ok", patch: [{ op: "replace", path: "/root/spans/0/text", value: "b" }] },
        { name: "bad", patch: [{ op: "replace", path: "/root/nope", value: 1 }] },
      ],
    };
    const r = sceneAtStep(bad, 1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("step 1");
    // The earlier (good) step folding still works on its own — the failure is the second step,
    // and it surfaces as an error, never a silently-half-applied tree.
    expect(sceneAtStep(bad, 0).ok).toBe(true);
  });

  test("folding does not mutate the source scene (clone discipline holds through steps)", () => {
    const before = JSON.stringify(STEPPED);
    sceneAtStep(STEPPED, 1);
    expect(JSON.stringify(STEPPED)).toBe(before);
  });
});

describe("applyScenePatch into nested children (box paths)", () => {
  const BOXED: Scene = {
    version: 1,
    root: {
      type: "box",
      id: "b",
      direction: "column",
      children: [
        { type: "text", id: "t0", spans: [{ text: "first" }] },
        {
          type: "box",
          id: "b1",
          direction: "row",
          children: [
            { type: "graph", id: "g", layout: "tree", nodes: [{ id: "n", label: "N" }], edges: [] },
          ],
        },
      ],
    },
  };

  test("a replace deep in /root/children/.../ updates the nested node", () => {
    const r = applyScenePatch(BOXED, [
      { op: "replace", path: "/root/children/0/spans/0/text", value: "changed" },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok && r.value.root.type === "box") {
      const child = r.value.root.children[0];
      expect(child?.type === "text" && child.spans[0]?.text).toBe("changed");
    }
  });

  test("a state flag patched onto a doubly-nested graph vertex resolves", () => {
    const r = applyScenePatch(BOXED, [
      { op: "add", path: "/root/children/1/children/0/nodes/0/state", value: "highlight" },
    ]);
    expect(r.ok).toBe(true);
  });

  test("a patch that breaks a nested node's schema is refused (re-parse catches it)", () => {
    const r = applyScenePatch(BOXED, [
      { op: "replace", path: "/root/children/0/type", value: "mystery" },
    ]);
    expect(r.ok).toBe(false);
  });

  test("an out-of-range nested child index is an error, never a silent no-op", () => {
    const r = applyScenePatch(BOXED, [
      { op: "replace", path: "/root/children/9/spans", value: [] },
    ]);
    expect(r.ok).toBe(false);
  });
});

describe("sceneTextOutline — per-node mechanical rules (goldens)", () => {
  test("text node renders its spans, emphasis as plain markers", () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "text",
        id: "t",
        spans: [
          { text: "ownership " },
          { text: "moves", emphasis: "strong" },
          { text: " unless you " },
          { text: "borrow", emphasis: "code" },
        ],
      },
    };
    expect(sceneTextOutline(s)).toBe("ownership *moves* unless you `borrow`");
  });

  test("box node indents children under its title", () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "box",
        id: "b",
        direction: "column",
        title: "Ownership",
        children: [
          { type: "text", id: "t", spans: [{ text: "line one" }] },
          {
            type: "box",
            id: "b2",
            direction: "row",
            children: [{ type: "text", id: "t2", spans: [{ text: "nested" }] }],
          },
        ],
      },
    };
    expect(sceneTextOutline(s)).toBe("Ownership\n  line one\n  box\n    nested");
  });

  test("graph node renders an edge list with [highlighted] markers", () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "graph",
        id: "g",
        layout: "dag",
        nodes: [
          { id: "a", label: "Owner" },
          { id: "b", label: "Borrow", state: "highlight" },
        ],
        edges: [{ from: "a", to: "b", label: "lends" }],
      },
    };
    expect(sceneTextOutline(s)).toBe("Owner -> Borrow [highlighted] (lends)");
  });

  test("table node aligns plain rows under headers", () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "table",
        id: "tb",
        columns: [{ header: "name" }, { header: "type" }],
        rows: [
          [{ text: "x" }, { text: "i32" }],
          [{ text: "count" }, { text: "u8" }],
        ],
      },
    };
    expect(sceneTextOutline(s)).toBe("name   type\nx      i32\ncount  u8");
  });

  test("chart node summarizes each series by min/max/last", () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "chart",
        id: "c",
        kind: "line",
        series: [{ name: "loss", points: [3, 5, 1] }],
      },
    };
    expect(sceneTextOutline(s)).toBe("loss [line]: min 1, max 5, last 1");
  });

  test("an empty chart series degrades to a (no data) line, never a crash", () => {
    const s: Scene = {
      version: 1,
      root: { type: "chart", id: "c", kind: "bar", series: [{ points: [] }] },
    };
    expect(sceneTextOutline(s)).toBe("series 1: (no data)");
  });
});

describe("sceneTextOutline — step and gate degradation (throughStep)", () => {
  const GATED: Scene = {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "before" }] },
    steps: [
      { name: "reveal-a", patch: [{ op: "replace", path: "/root/spans/0/text", value: "step-a" }] },
      { name: "predict", patch: [], gate: { item: "i-predict" } },
      { name: "reveal-b", patch: [{ op: "replace", path: "/root/spans/0/text", value: "step-b" }] },
    ],
  };

  test("the base outline lists steps up to the first gate, then the gate prompt placeholder", () => {
    // Steps past an unattempted gate are NOT in the outline (plans/09's honest gate degradation).
    expect(sceneTextOutline(GATED)).toBe("before\n▸ step: reveal-a\n[gate: predict — i-predict]");
  });

  test("revealing through the first step folds it and shows the next steps", () => {
    expect(sceneTextOutline(GATED, { throughStep: 0 })).toBe("step-a\n[gate: predict — i-predict]");
  });

  test("once revealed through the gate, the post-gate content appears", () => {
    expect(sceneTextOutline(GATED, { throughStep: 1 })).toBe("step-a\n▸ step: reveal-b");
  });

  test("revealing through the last step shows the final folded state with no trailing steps", () => {
    expect(sceneTextOutline(GATED, { throughStep: 2 })).toBe("step-b");
  });

  test("a malformed step fold degrades to the base outline rather than crash", () => {
    const broken: Scene = {
      version: 1,
      root: { type: "text", id: "t", spans: [{ text: "base" }] },
      steps: [{ name: "bad", patch: [{ op: "replace", path: "/root/nope", value: 1 }] }],
    };
    // throughStep 0 fails to fold; the outline still produces the base text, never throwing.
    expect(sceneTextOutline(broken, { throughStep: 0 })).toContain("base");
  });

  test("a gatePrompt resolver renders the linked Item's prompt in place of its id (v0.2)", () => {
    // The daemon supplies the lookup at the snapshot level; the schema stays pure (no DB).
    const out = sceneTextOutline(GATED, {
      gatePrompt: (item) => (item === "i-predict" ? "What does s point to now?" : undefined),
    });
    expect(out).toBe("before\n▸ step: reveal-a\n[gate: predict — What does s point to now?]");
  });

  test("an unresolved gatePrompt (unknown Item, or no resolver) falls back to the Item id", () => {
    const out = sceneTextOutline(GATED, { gatePrompt: () => undefined });
    expect(out).toContain("[gate: predict — i-predict]");
  });
});

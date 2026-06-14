import { describe, expect, test } from "bun:test";
import {
  CodeRegion,
  SCENE_VERSION,
  type Scene,
  SceneNode,
  Scene as SceneSchema,
} from "@tuitor/schemas";

// Scene code-node bounds (plans/09, v0.1 ration). The catalog is a closed discriminated union
// on `type` with only the `code` node; the JSON-Patch applier and the text outline are covered
// in scene-patch.test.ts. This file pins the region/version bounds the node enforces: lines are
// 1-based positive, columns are 0-based non-negative, and the version literal is fixed.

function makeScene(rootOverrides?: Record<string, unknown>): unknown {
  return {
    version: SCENE_VERSION,
    root: {
      type: "code",
      id: "n1",
      source: "let x = 1;\nlet y = x;",
      language: "rust",
      ...rootOverrides,
    },
  };
}

describe("Scene — version and node-type closure", () => {
  test("a minimal code-node scene parses", () => {
    expect(SceneSchema.safeParse(makeScene()).success).toBe(true);
  });

  test("the wrong scene version is refused", () => {
    expect(SceneSchema.safeParse({ ...(makeScene() as object), version: 2 }).success).toBe(false);
  });

  test("an unknown node type is refused (the catalog is closed)", () => {
    expect(SceneSchema.safeParse({ version: 1, root: { type: "graph", id: "g" } }).success).toBe(
      false,
    );
  });

  test("a code node without source or language is refused", () => {
    expect(SceneSchema.safeParse({ version: 1, root: { type: "code", id: "n1" } }).success).toBe(
      false,
    );
  });
});

describe("CodeRegion — line is 1-based positive", () => {
  test("line 1 (the floor) is accepted", () => {
    expect(CodeRegion.safeParse({ line: 1 }).success).toBe(true);
  });

  test("line 0 is refused (lines are 1-based)", () => {
    expect(CodeRegion.safeParse({ line: 0 }).success).toBe(false);
  });

  test("a negative line is refused", () => {
    expect(CodeRegion.safeParse({ line: -1 }).success).toBe(false);
  });

  test("a fractional line is refused", () => {
    expect(CodeRegion.safeParse({ line: 1.5 }).success).toBe(false);
  });
});

describe("CodeRegion — columns are 0-based non-negative", () => {
  test("startCol/endCol of 0 (the floor) are accepted", () => {
    expect(CodeRegion.safeParse({ line: 1, startCol: 0, endCol: 0 }).success).toBe(true);
  });

  test("a negative startCol is refused", () => {
    expect(CodeRegion.safeParse({ line: 1, startCol: -1 }).success).toBe(false);
  });

  test("a negative endCol is refused", () => {
    expect(CodeRegion.safeParse({ line: 1, endCol: -1 }).success).toBe(false);
  });

  test("columns are optional (a whole-line region carries neither)", () => {
    expect(CodeRegion.safeParse({ line: 7 }).success).toBe(true);
  });
});

describe("Scene — highlight/dim regions and gutter annotations validate by their bounds", () => {
  test("a highlight region with an out-of-bounds line is refused", () => {
    expect(SceneSchema.safeParse(makeScene({ highlight: [{ line: 0 }] })).success).toBe(false);
  });

  test("a dim region with a negative column is refused", () => {
    expect(SceneSchema.safeParse(makeScene({ dim: [{ line: 1, startCol: -2 }] })).success).toBe(
      false,
    );
  });

  test("a gutter annotation must name a positive line", () => {
    expect(SceneSchema.safeParse(makeScene({ gutter: [{ line: 0, text: "note" }] })).success).toBe(
      false,
    );
  });

  test("valid highlight + dim + gutter together round-trip", () => {
    const scene: Scene = SceneSchema.parse(
      makeScene({
        highlight: [{ line: 1, startCol: 0, endCol: 5 }],
        dim: [{ line: 2 }],
        gutter: [{ line: 2, text: "x is moved here" }],
      }),
    );
    expect(SceneSchema.parse(scene)).toEqual(scene);
  });
});

// The v1 catalog appended these node types (plans/09 §coordinate model). Every node keeps the
// no-geometry rule (`.strict()` rejects an x/y/width field) and the closed-union rule (an
// unknown `type` fails parse). These pin the *shape* the agent must describe — intent and
// structure, never pixels.

describe("text node — styled spans, theme roles only", () => {
  test("a span with emphasis and a theme role parses", () => {
    expect(
      SceneNode.safeParse({
        type: "text",
        id: "t",
        spans: [{ text: "hi", emphasis: "strong", role: "accent" }],
      }).success,
    ).toBe(true);
  });

  test("an unknown emphasis is refused", () => {
    expect(
      SceneNode.safeParse({ type: "text", id: "t", spans: [{ text: "x", emphasis: "loud" }] })
        .success,
    ).toBe(false);
  });

  test("a raw color role (not a theme role) is refused", () => {
    expect(
      SceneNode.safeParse({ type: "text", id: "t", spans: [{ text: "x", role: "#ff0000" }] })
        .success,
    ).toBe(false);
  });

  test("a geometry field on a span is refused (no pixels from the agent)", () => {
    expect(
      SceneNode.safeParse({ type: "text", id: "t", spans: [{ text: "x", width: 4 }] }).success,
    ).toBe(false);
  });
});

describe("box node — recursive children, no geometry", () => {
  test("a box nesting a box and a text parses", () => {
    expect(
      SceneNode.safeParse({
        type: "box",
        id: "b",
        direction: "column",
        gap: 1,
        border: true,
        title: "T",
        children: [
          { type: "text", id: "t", spans: [{ text: "a" }] },
          { type: "box", id: "b2", direction: "row", children: [] },
        ],
      }).success,
    ).toBe(true);
  });

  test("an unknown child type is refused (the catalog is closed at every depth)", () => {
    expect(
      SceneNode.safeParse({
        type: "box",
        id: "b",
        direction: "row",
        children: [{ type: "widget", id: "w" }],
      }).success,
    ).toBe(false);
  });

  test("an x/y geometry field on the box is refused", () => {
    expect(
      SceneNode.safeParse({ type: "box", id: "b", direction: "row", children: [], x: 0, y: 0 })
        .success,
    ).toBe(false);
  });

  test("a bad direction is refused", () => {
    expect(
      SceneNode.safeParse({ type: "box", id: "b", direction: "diagonal", children: [] }).success,
    ).toBe(false);
  });

  test("a negative gap is refused", () => {
    expect(
      SceneNode.safeParse({ type: "box", id: "b", direction: "row", gap: -1, children: [] })
        .success,
    ).toBe(false);
  });
});

describe("graph node — nodes/edges with state flags, auto-layout", () => {
  const base = {
    type: "graph",
    id: "g",
    layout: "tree",
    nodes: [
      { id: "a", label: "A" },
      { id: "b", label: "B", state: "highlight" },
    ],
    edges: [{ from: "a", to: "b", label: "owns", state: "dim" }],
  };

  test("a tree-layout graph with node/edge states parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });

  test("the dag layout parses", () => {
    expect(SceneNode.safeParse({ ...base, layout: "dag" }).success).toBe(true);
  });

  test("an unknown layout is refused", () => {
    expect(SceneNode.safeParse({ ...base, layout: "radial" }).success).toBe(false);
  });

  test("an unknown node state is refused", () => {
    expect(
      SceneNode.safeParse({ ...base, nodes: [{ id: "a", label: "A", state: "glow" }] }).success,
    ).toBe(false);
  });

  test("a geometry field on a vertex is refused", () => {
    expect(SceneNode.safeParse({ ...base, nodes: [{ id: "a", label: "A", x: 3 }] }).success).toBe(
      false,
    );
  });
});

describe("table node — columns and emphasis-bearing cells", () => {
  const base = {
    type: "table",
    id: "tb",
    columns: [{ header: "name" }, { header: "kind" }],
    rows: [[{ text: "x" }, { text: "i32", emphasis: "code" }]],
  };

  test("a table with headers and cell emphasis parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });

  test("an unknown cell emphasis is refused", () => {
    expect(
      SceneNode.safeParse({ ...base, rows: [[{ text: "x", emphasis: "huge" }]] }).success,
    ).toBe(false);
  });

  test("a width field on a column is refused (no geometry)", () => {
    expect(SceneNode.safeParse({ ...base, columns: [{ header: "name", width: 10 }] }).success).toBe(
      false,
    );
  });
});

describe("chart node — data series in, rendering owned by the interpreter", () => {
  const base = {
    type: "chart",
    id: "c",
    kind: "line",
    series: [{ name: "loss", points: [3, 2, 1] }],
    xLabels: ["t0", "t1", "t2"],
  };

  test("a line chart with a named series parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });

  test("a bar chart parses", () => {
    expect(SceneNode.safeParse({ ...base, kind: "bar" }).success).toBe(true);
  });

  test("an unknown chart kind is refused", () => {
    expect(SceneNode.safeParse({ ...base, kind: "pie" }).success).toBe(false);
  });

  test("non-numeric points are refused", () => {
    expect(SceneNode.safeParse({ ...base, series: [{ points: ["a", "b"] }] }).success).toBe(false);
  });

  test("a height field is refused (the interpreter owns geometry)", () => {
    expect(SceneNode.safeParse({ ...base, height: 8 }).success).toBe(false);
  });
});

// v2 catalog additions (adaptive-canvas scope §4). Each new node keeps the no-geometry rule
// (`.strict()` rejects x/y/width) and the closed-union rule (unknown `type` fails parse). These pin
// the shapes the taxonomy needs; the renderer + text outline are covered in scene-patch.test.ts.

describe("diagram node — free node-link layout", () => {
  const base = {
    type: "diagram",
    id: "d",
    layout: "force",
    nodes: [{ id: "a", label: "A" }],
    edges: [{ from: "a", to: "a", label: "self" }],
  };
  test("a force-layout diagram parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });
  test("the layered layout parses", () => {
    expect(SceneNode.safeParse({ ...base, layout: "layered" }).success).toBe(true);
  });
  test("an unknown layout is refused", () => {
    expect(SceneNode.safeParse({ ...base, layout: "tree" }).success).toBe(false);
  });
});

describe("tree node — explicit nested hierarchy", () => {
  const base = {
    type: "tree",
    id: "t",
    root: {
      id: "r",
      label: "root",
      children: [
        { id: "a", label: "a", state: "highlight" },
        { id: "b", label: "b", children: [{ id: "c", label: "c" }] },
      ],
    },
  };
  test("a nested tree parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });
  test("a geometry field on a tree item is refused", () => {
    expect(SceneNode.safeParse({ ...base, root: { id: "r", label: "root", x: 2 } }).success).toBe(
      false,
    );
  });
  test("an unknown node state on an item is refused at depth", () => {
    expect(
      SceneNode.safeParse({
        ...base,
        root: { id: "r", label: "root", children: [{ id: "a", label: "a", state: "glow" }] },
      }).success,
    ).toBe(false);
  });
});

describe("state-diagram node — highlightable active state", () => {
  const base = {
    type: "state-diagram",
    id: "sd",
    initial: "idle",
    states: [
      { id: "idle", label: "Idle", state: "highlight" },
      { id: "run", label: "Running" },
    ],
    transitions: [{ from: "idle", to: "run", label: "start" }],
  };
  test("a state machine with an active state parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });
  test("initial is optional", () => {
    const { initial, ...rest } = base;
    void initial;
    expect(SceneNode.safeParse(rest).success).toBe(true);
  });
  test("a width on a state is refused", () => {
    expect(
      SceneNode.safeParse({ ...base, states: [{ id: "idle", label: "Idle", width: 3 }] }).success,
    ).toBe(false);
  });
});

describe("causal-loop node — signed edges and R/B loops", () => {
  const base = {
    type: "causal-loop",
    id: "cl",
    nodes: [
      { id: "births", label: "Births" },
      { id: "pop", label: "Population" },
    ],
    edges: [
      { from: "births", to: "pop", polarity: "positive", loop: "R1" },
      { from: "pop", to: "births", polarity: "positive", loop: "R1" },
    ],
    loops: [{ id: "R1", kind: "reinforcing", label: "growth" }],
  };
  test("a reinforcing loop parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });
  test("a balancing loop kind parses", () => {
    expect(SceneNode.safeParse({ ...base, loops: [{ id: "B1", kind: "balancing" }] }).success).toBe(
      true,
    );
  });
  test("an edge without polarity is refused (a causal edge must be signed)", () => {
    expect(SceneNode.safeParse({ ...base, edges: [{ from: "births", to: "pop" }] }).success).toBe(
      false,
    );
  });
  test("an unknown polarity is refused", () => {
    expect(
      SceneNode.safeParse({
        ...base,
        edges: [{ from: "births", to: "pop", polarity: "neutral" }],
      }).success,
    ).toBe(false);
  });
});

describe("flow node — width-proportional, non-negative magnitudes", () => {
  const base = {
    type: "flow",
    id: "f",
    nodes: [
      { id: "src", label: "Source" },
      { id: "dst", label: "Sink" },
    ],
    links: [{ from: "src", to: "dst", value: 12, label: "kWh" }],
  };
  test("a flow with a positive magnitude parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });
  test("a zero magnitude parses (the floor)", () => {
    expect(
      SceneNode.safeParse({ ...base, links: [{ from: "src", to: "dst", value: 0 }] }).success,
    ).toBe(true);
  });
  test("a negative magnitude is refused", () => {
    expect(
      SceneNode.safeParse({ ...base, links: [{ from: "src", to: "dst", value: -1 }] }).success,
    ).toBe(false);
  });
});

describe("sequence-diagram node — ordered messages between participants", () => {
  const base = {
    type: "sequence-diagram",
    id: "seq",
    participants: [
      { id: "cli", label: "CLI" },
      { id: "d", label: "daemon" },
    ],
    messages: [
      { from: "cli", to: "d", label: "dispatch", kind: "sync" },
      { from: "d", to: "cli", label: "response", kind: "return" },
    ],
  };
  test("a request/response sequence parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });
  test("the message kind is optional", () => {
    expect(
      SceneNode.safeParse({ ...base, messages: [{ from: "cli", to: "d", label: "x" }] }).success,
    ).toBe(true);
  });
  test("an unknown message kind is refused", () => {
    expect(
      SceneNode.safeParse({
        ...base,
        messages: [{ from: "cli", to: "d", label: "x", kind: "fire" }],
      }).success,
    ).toBe(false);
  });
});

describe("timeline node — lanes and events with ordinates", () => {
  const base = {
    type: "timeline",
    id: "tl",
    lanes: [
      { id: "events", label: "Events" },
      { id: "trends", label: "Trends" },
    ],
    events: [
      { lane: "events", at: 1914, label: "WWI begins" },
      { lane: "trends", at: 1900, end: 1945, label: "Industrialization" },
    ],
  };
  test("a two-lane timeline with a point and a span parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });
  test("negative ordinates are allowed (e.g. BCE years)", () => {
    expect(
      SceneNode.safeParse({ ...base, events: [{ lane: "events", at: -44, label: "Caesar" }] })
        .success,
    ).toBe(true);
  });
  test("a geometry field on an event is refused", () => {
    expect(
      SceneNode.safeParse({ ...base, events: [{ lane: "events", at: 1, label: "x", x: 5 }] })
        .success,
    ).toBe(false);
  });
});

describe("heatmap node — row-major numeric matrix", () => {
  const base = {
    type: "heatmap",
    id: "h",
    values: [
      [0.1, 0.2],
      [0.3, 0.4],
    ],
    rowLabels: ["a", "b"],
    colLabels: ["x", "y"],
  };
  test("a labeled matrix parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });
  test("labels are optional", () => {
    expect(SceneNode.safeParse({ type: "heatmap", id: "h", values: [[1]] }).success).toBe(true);
  });
  test("non-numeric cells are refused", () => {
    expect(SceneNode.safeParse({ ...base, values: [["a"]] }).success).toBe(false);
  });
  test("an optional integer cursor parses (G12 — the dot on the surface)", () => {
    expect(SceneNode.safeParse({ ...base, cursor: { row: 1, col: 0 } }).success).toBe(true);
    // The cursor is the slider's patch target; a fractional cell is refused (cells are integer-indexed).
    expect(SceneNode.safeParse({ ...base, cursor: { row: 1.5, col: 0 } }).success).toBe(false);
  });
});

describe("comparison-table node — subjects vs criteria", () => {
  const base = {
    type: "comparison-table",
    id: "ct",
    subjects: ["Array", "Linked List"],
    criteria: ["random access", "insert front"],
    cells: [
      [{ text: "O(1)", emphasis: "strong" }, { text: "O(n)" }],
      [{ text: "O(n)" }, { text: "O(1)", emphasis: "strong" }],
    ],
  };
  test("a comparison grid parses", () => {
    expect(SceneNode.safeParse(base).success).toBe(true);
  });
  test("an unknown cell emphasis is refused", () => {
    expect(
      SceneNode.safeParse({ ...base, cells: [[{ text: "x", emphasis: "huge" }]] }).success,
    ).toBe(false);
  });
});

describe("the v1 catalog is still closed at every depth", () => {
  test("an unknown node type appended is still refused", () => {
    expect(SceneNode.safeParse({ type: "hologram", id: "x" }).success).toBe(false);
  });
});

import { describe, expect, test } from "bun:test";
import type { Scene } from "@tuitor/schemas";
import { SceneRenderable, sceneFloor } from "../src/scene";
import { setupRenderer } from "./helpers";

// Golden char frames for the v1 catalog nodes the Scene interpreter renders (plans/09; v0.2
// step 1). createTestRenderer + captureCharFrame are deterministic — no PTY, no async layout,
// no clock — so each node type's render, step navigation, and degradation snapshot stably. A
// flapping snapshot is a nondeterminism bug to fix at the source, never an assert to loosen.

async function frameOf(scene: Scene, width: number): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, 16);
  try {
    renderer.root.add(new SceneRenderable(renderer, scene));
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

async function frameOfFloor(scene: Scene, width: number): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, 16);
  try {
    renderer.root.add(sceneFloor(renderer, scene));
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

describe("node golden frames", () => {
  test("text node — styled spans by theme role + emphasis", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "text",
        id: "t",
        spans: [
          { text: "Ownership ", role: "text" },
          { text: "moves", emphasis: "strong", role: "accent" },
          { text: " unless you ", role: "text" },
          { text: "borrow", emphasis: "code" },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("box node — nested flex with title and border", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "box",
        id: "b",
        direction: "column",
        gap: 1,
        border: true,
        title: "Ownership",
        children: [
          { type: "text", id: "t", spans: [{ text: "the owner holds the value" }] },
          {
            type: "box",
            id: "b2",
            direction: "row",
            gap: 2,
            children: [
              { type: "text", id: "l", spans: [{ text: "left", role: "accent" }] },
              { type: "text", id: "r", spans: [{ text: "right", role: "muted" }] },
            ],
          },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("graph node — tree layout with box-drawing and highlight", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "graph",
        id: "g",
        layout: "tree",
        nodes: [
          { id: "root", label: "Value" },
          { id: "a", label: "Owner", state: "highlight" },
          { id: "b", label: "Borrow" },
          { id: "c", label: "MutBorrow", state: "dim" },
        ],
        edges: [
          { from: "root", to: "a" },
          { from: "a", to: "b" },
          { from: "a", to: "c" },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("graph node — dag layout with layered connectors", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "graph",
        id: "g",
        layout: "dag",
        nodes: [
          { id: "a", label: "alloc" },
          { id: "b", label: "use" },
          { id: "c", label: "free", state: "highlight" },
        ],
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "c", label: "drop", state: "highlight" },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("table node — aligned columns with cell emphasis", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "table",
        id: "tb",
        columns: [{ header: "binding" }, { header: "type" }, { header: "moved?" }],
        rows: [
          [
            { text: "s" },
            { text: "String", emphasis: "code" },
            { text: "yes", emphasis: "strong" },
          ],
          [{ text: "n" }, { text: "i32", emphasis: "code" }, { text: "no", emphasis: "dim" }],
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("chart node — braille line rendering", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "chart",
        id: "c",
        kind: "line",
        series: [{ name: "loss", points: [8, 6, 7, 4, 5, 2, 3, 1] }],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("chart node — bar rendering", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "chart",
        id: "c",
        kind: "bar",
        series: [{ name: "count", points: [2, 5, 3, 8] }],
        xLabels: ["a", "b", "c", "d"],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("heatmap node — truecolor density grid with row/col labels", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "heatmap",
        id: "h",
        rowLabels: ["x", "y", "z"],
        colLabels: ["jan", "feb", "mar"],
        values: [
          [0, 3, 6],
          [2, 5, 8],
          [9, 1, 4],
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("timeline node — lanes with playhead and event labels", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "timeline",
        id: "tl",
        lanes: [
          { id: "events", label: "Events" },
          { id: "trends", label: "Trends" },
        ],
        events: [
          { lane: "events", at: 1914, label: "WWI", state: "highlight" },
          { lane: "events", at: 1939, label: "WWII" },
          { lane: "trends", at: 1900, end: 1945, label: "industrial" },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("timeline node — clustered long labels truncate cleanly, never interleave", async () => {
    // Regression (dogfood Finding 1): three events crammed into adjacent columns with labels longer
    // than the gap between them. The old code wrote each label's FULL text, skipping only already-
    // filled cells, so a long label's tail leaked into the gaps the next label left — garbling both
    // (the live WW1 frame showed `DualrAlliance:aGermany+IAustria-Hungary`). Each label must now stop
    // before the next mark's column. The earlier (longer) labels get clipped; the first survives intact.
    const s: Scene = {
      version: 1,
      root: {
        type: "timeline",
        id: "tl",
        lanes: [{ id: "e", label: "Alliances" }],
        events: [
          { lane: "e", at: 1, label: "Dual Alliance: Germany + Austria-Hungary" },
          { lane: "e", at: 2, label: "Bosnian Crisis" },
          { lane: "e", at: 3, label: "July Crisis" },
        ],
      },
    };
    const frame = await frameOf(s, 60);
    // No interleaving: the second label's distinctive head ("Bosnian") never appears spliced inside the
    // first ("Germany"/"Austria"), and no garbled run like the dogfood's `Germanysian` survives.
    expect(frame).not.toContain("Germanysian");
    expect(frame).not.toContain("Bosniank");
    // The clustered later labels are clipped rather than overrunning — their tails are dropped.
    expect(frame).not.toContain("July Crisis");
    expect(frame).toMatchSnapshot();
  });

  test("comparison-table node — criteria rows, subject columns, emphasis", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "comparison-table",
        id: "ct",
        subjects: ["Array", "LinkedList"],
        criteria: ["index", "insert head"],
        cells: [
          [{ text: "O(1)", emphasis: "strong" }, { text: "O(n)" }],
          [{ text: "O(n)" }, { text: "O(1)", emphasis: "strong" }],
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  // ── slice R2: diagram family ─────────────────────────────────────────────────────────────
  test("diagram node — layered node-link with highlight and edge labels", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "diagram",
        id: "d",
        layout: "layered",
        nodes: [
          { id: "req", label: "Request" },
          { id: "router", label: "Router", state: "highlight" },
          { id: "handler", label: "Handler" },
          { id: "db", label: "DB", state: "dim" },
        ],
        edges: [
          { from: "req", to: "router", label: "GET /x" },
          { from: "router", to: "handler" },
          { from: "handler", to: "db", label: "query", state: "highlight" },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("diagram node — force layout degrades to deterministic adjacency listing", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "diagram",
        id: "d",
        layout: "force",
        nodes: [
          { id: "a", label: "Alpha", state: "highlight" },
          { id: "b", label: "Beta" },
          { id: "c", label: "Gamma" },
        ],
        edges: [
          { from: "a", to: "b", label: "rel" },
          { from: "a", to: "c" },
          { from: "b", to: "c" },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("tree node — ASCII tree with box-drawing branches and highlight", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "tree",
        id: "tr",
        root: {
          id: "src",
          label: "src/",
          children: [
            {
              id: "scene",
              label: "scene.ts",
              state: "highlight",
              children: [
                { id: "render", label: "renderNode()" },
                { id: "fold", label: "sceneAtStep()", state: "dim" },
              ],
            },
            { id: "theme", label: "theme.ts" },
          ],
        },
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("state-diagram node — initial entry, active state, labeled transitions", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "state-diagram",
        id: "sd",
        initial: "idle",
        states: [
          { id: "idle", label: "Idle" },
          { id: "running", label: "Running", state: "highlight" },
          { id: "done", label: "Done" },
        ],
        transitions: [
          { from: "idle", to: "running", label: "start" },
          { from: "running", to: "done", label: "finish", state: "highlight" },
          { from: "running", to: "idle", label: "cancel" },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("causal-loop node — signed edges and R/B loop badges", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "causal-loop",
        id: "cl",
        nodes: [
          { id: "births", label: "Births" },
          { id: "pop", label: "Population" },
          { id: "deaths", label: "Deaths" },
        ],
        edges: [
          { from: "pop", to: "births", polarity: "positive", loop: "R1" },
          { from: "births", to: "pop", polarity: "positive", loop: "R1" },
          { from: "pop", to: "deaths", polarity: "positive", loop: "B1" },
          { from: "deaths", to: "pop", polarity: "negative", loop: "B1", label: "drain" },
        ],
        loops: [
          { id: "R1", kind: "reinforcing", label: "growth" },
          { id: "B1", kind: "balancing", label: "death control" },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("flow node — width-proportional Sankey bands", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "flow",
        id: "fl",
        nodes: [
          { id: "src", label: "Coal" },
          { id: "plant", label: "Plant" },
          { id: "grid", label: "Grid" },
          { id: "loss", label: "Loss" },
        ],
        links: [
          { from: "src", to: "plant", value: 100 },
          { from: "plant", to: "grid", value: 38, label: "useful", state: "highlight" },
          { from: "plant", to: "loss", value: 62 },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });

  test("sequence-diagram node — participant lifelines and ordered messages", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "sequence-diagram",
        id: "sq",
        participants: [
          { id: "client", label: "Client" },
          { id: "api", label: "API" },
          { id: "db", label: "DB" },
        ],
        messages: [
          { from: "client", to: "api", label: "POST /login", kind: "sync" },
          { from: "api", to: "db", label: "SELECT user", kind: "async", state: "highlight" },
          { from: "db", to: "api", label: "row", kind: "return" },
          { from: "api", to: "client", label: "200 OK", kind: "return" },
        ],
      },
    };
    expect(await frameOf(s, 60)).toMatchSnapshot();
  });
});

describe("step navigation frames (base -> next -> prev)", () => {
  const STEPPED: Scene = {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "step zero (base)", role: "muted" }] },
    steps: [
      {
        name: "one",
        patch: [
          { op: "replace", path: "/root/spans/0/text", value: "step one" },
          { op: "replace", path: "/root/spans/0/role", value: "accent" },
        ],
      },
      {
        name: "two",
        patch: [{ op: "replace", path: "/root/spans/0/text", value: "step two" }],
      },
    ],
  };

  async function frames(): Promise<{ base: string; next: string; back: string }> {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 12);
    try {
      const node = new SceneRenderable(renderer, STEPPED);
      renderer.root.add(node);
      await renderOnce();
      const base = captureCharFrame();
      node.next();
      await renderOnce();
      const next = captureCharFrame();
      node.prev();
      await renderOnce();
      const back = captureCharFrame();
      return { base, next, back };
    } finally {
      renderer.destroy();
    }
  }

  test("base renders the unfolded scene, next folds step 0, prev returns to base", async () => {
    const { base, next, back } = await frames();
    expect(base).toMatchSnapshot();
    expect(next).toMatchSnapshot();
    // prev returns exactly to the base state — renderer-local navigation is reversible.
    expect(back).toBe(base);
  });

  test("step index tracks next/prev and clamps at both ends", async () => {
    const { renderer, renderOnce } = await setupRenderer(60, 12);
    try {
      const node = new SceneRenderable(renderer, STEPPED);
      renderer.root.add(node);
      await renderOnce();
      expect(node.step).toBe(-1);
      node.prev();
      expect(node.step).toBe(-1); // already at the base; prev clamps
      node.next();
      node.next();
      expect(node.step).toBe(1);
      node.next();
      expect(node.step).toBe(1); // at the last step; next clamps
    } finally {
      renderer.destroy();
    }
  });
});

describe("degradation golden frames", () => {
  test("a graph degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "graph",
        id: "g",
        layout: "tree",
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B", state: "highlight" },
        ],
        edges: [{ from: "a", to: "b", label: "owns" }],
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  test("a gated stepped scene's outline floor withholds post-gate content", async () => {
    const s: Scene = {
      version: 1,
      root: { type: "text", id: "t", spans: [{ text: "predict the next value" }] },
      steps: [{ name: "predict", patch: [], gate: { item: "i-guess" } }],
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  test("a heatmap degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "heatmap",
        id: "h",
        rowLabels: ["x", "y"],
        colLabels: ["a", "b"],
        values: [
          [1, 2],
          [3, 4],
        ],
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  test("a timeline degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "timeline",
        id: "tl",
        lanes: [{ id: "e", label: "Events" }],
        events: [
          { lane: "e", at: 2, label: "second" },
          { lane: "e", at: 1, label: "first" },
        ],
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  test("a comparison-table degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "comparison-table",
        id: "ct",
        subjects: ["A", "B"],
        criteria: ["speed"],
        cells: [[{ text: "fast" }, { text: "slow" }]],
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  // ── slice R2: diagram family degradation (the ladder always lands) ───────────────────────
  test("a diagram degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "diagram",
        id: "d",
        layout: "layered",
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B", state: "highlight" },
        ],
        edges: [{ from: "a", to: "b", label: "rel" }],
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  test("a tree degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "tree",
        id: "tr",
        root: {
          id: "r",
          label: "root",
          children: [
            { id: "a", label: "a", state: "highlight" },
            { id: "b", label: "b" },
          ],
        },
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  test("a state-diagram degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "state-diagram",
        id: "sd",
        initial: "a",
        states: [
          { id: "a", label: "A" },
          { id: "b", label: "B", state: "highlight" },
        ],
        transitions: [{ from: "a", to: "b", label: "go" }],
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  test("a causal-loop degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "causal-loop",
        id: "cl",
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        edges: [
          { from: "a", to: "b", polarity: "positive", loop: "R1" },
          { from: "b", to: "a", polarity: "negative", loop: "R1" },
        ],
        loops: [{ id: "R1", kind: "reinforcing" }],
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  test("a flow degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "flow",
        id: "fl",
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        links: [{ from: "a", to: "b", value: 5, label: "x" }],
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });

  test("a sequence-diagram degrades to its mechanical text outline", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "sequence-diagram",
        id: "sq",
        participants: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        messages: [
          { from: "a", to: "b", label: "call", kind: "sync" },
          { from: "b", to: "a", label: "reply", kind: "return" },
        ],
      },
    };
    expect(await frameOfFloor(s, 60)).toMatchSnapshot();
  });
});

describe("renderer degradation (never crash mid-session)", () => {
  test("empty/degenerate nodes render without throwing", async () => {
    const cases: Scene[] = [
      { version: 1, root: { type: "text", id: "t", spans: [] } },
      { version: 1, root: { type: "box", id: "b", direction: "row", children: [] } },
      { version: 1, root: { type: "graph", id: "g", layout: "tree", nodes: [], edges: [] } },
      {
        version: 1,
        root: { type: "table", id: "tb", columns: [{ header: "h" }], rows: [] },
      },
      { version: 1, root: { type: "chart", id: "c", kind: "line", series: [] } },
      { version: 1, root: { type: "heatmap", id: "h", values: [] } },
      { version: 1, root: { type: "timeline", id: "tl", lanes: [], events: [] } },
      {
        version: 1,
        root: { type: "comparison-table", id: "ct", subjects: [], criteria: [], cells: [] },
      },
      { version: 1, root: { type: "diagram", id: "d", layout: "force", nodes: [], edges: [] } },
      { version: 1, root: { type: "tree", id: "tr", root: { id: "r", label: "" } } },
      {
        version: 1,
        root: { type: "state-diagram", id: "sd", states: [], transitions: [] },
      },
      { version: 1, root: { type: "causal-loop", id: "cl", nodes: [], edges: [] } },
      { version: 1, root: { type: "flow", id: "fl", nodes: [], links: [] } },
      {
        version: 1,
        root: { type: "sequence-diagram", id: "sq", participants: [], messages: [] },
      },
    ];
    for (const s of cases) expect(typeof (await frameOf(s, 40))).toBe("string");
  });

  test("a diagram with a cycle renders without looping forever", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "diagram",
        id: "d",
        layout: "layered",
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "a" },
        ],
      },
    };
    expect(typeof (await frameOf(s, 40))).toBe("string");
  });

  test("a graph with a cycle renders without looping forever", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "graph",
        id: "g",
        layout: "tree",
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "a" },
        ],
      },
    };
    expect(typeof (await frameOf(s, 40))).toBe("string");
  });

  test("a patch into a nested child re-renders the live tree (not a re-send)", async () => {
    const { renderer, renderOnce } = await setupRenderer(60, 12);
    try {
      const scene: Scene = {
        version: 1,
        root: {
          type: "box",
          id: "b",
          direction: "column",
          children: [{ type: "text", id: "t", spans: [{ text: "old" }] }],
        },
      };
      const node = new SceneRenderable(renderer, scene);
      renderer.root.add(node);
      await renderOnce();
      const r = node.applyPatch([
        { op: "replace", path: "/root/children/0/spans/0/text", value: "new" },
      ]);
      expect(r.ok).toBe(true);
      await renderOnce();
      if (node.current.root.type === "box") {
        const child = node.current.root.children[0];
        expect(child?.type === "text" && child.spans[0]?.text).toBe("new");
      }
    } finally {
      renderer.destroy();
    }
  });
});

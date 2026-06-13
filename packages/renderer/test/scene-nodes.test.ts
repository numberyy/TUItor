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
    ];
    for (const s of cases) expect(typeof (await frameOf(s, 40))).toBe("string");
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

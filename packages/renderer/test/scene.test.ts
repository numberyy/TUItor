import { describe, expect, test } from "bun:test";
import type { CodeNode, Scene, ScenePatch } from "@tuitor/schemas";
import { codeSegments, SceneRenderable, sceneFloor } from "../src/scene";
import { setupRenderer } from "./helpers";

// Scene interpreter golden frames (roadmap 01; step-6 mandate). createTestRenderer +
// captureCharFrame are deterministic — no PTY, no real terminal, no async highlight — so the
// `code` node's region rendering, gutter, after-patch state, and the degradation path each
// snapshot stably. A flapping snapshot is a nondeterminism bug to fix at the source.

const SRC = "fn main() {\n  let x = 1;\n  let y = x + 1;\n}";

function scene(overrides: Partial<Scene["root"] & { type: "code" }> = {}): Scene {
  return {
    version: 1,
    root: {
      type: "code",
      id: "n1",
      source: SRC,
      language: "rust",
      ...overrides,
    },
  };
}

async function frameOfScene(
  s: Scene,
  patch: ScenePatch | undefined,
  width: number,
): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, 12);
  try {
    const node = new SceneRenderable(renderer, s);
    renderer.root.add(node);
    await renderOnce();
    if (patch) {
      const r = node.applyPatch(patch);
      expect(r.ok).toBe(true);
      await renderOnce();
    }
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

async function frameOfFloor(s: Scene, width: number): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, 12);
  try {
    renderer.root.add(sceneFloor(renderer, s));
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

describe("code-node golden frames", () => {
  test("highlight regions", async () => {
    expect(
      await frameOfScene(
        scene({ highlight: [{ line: 2 }, { line: 3, startCol: 6, endCol: 11 }] }),
        undefined,
        60,
      ),
    ).toMatchSnapshot();
  });

  test("dim regions", async () => {
    expect(
      await frameOfScene(scene({ dim: [{ line: 1 }, { line: 4 }] }), undefined, 60),
    ).toMatchSnapshot();
  });

  test("gutter annotations", async () => {
    expect(
      await frameOfScene(
        scene({
          gutter: [
            { line: 2, text: "bind x" },
            { line: 3, text: "use x" },
          ],
        }),
        undefined,
        60,
      ),
    ).toMatchSnapshot();
  });

  test("highlight wins over dim on overlap", async () => {
    expect(
      await frameOfScene(
        scene({ dim: [{ line: 2 }], highlight: [{ line: 2, startCol: 2, endCol: 5 }] }),
        undefined,
        60,
      ),
    ).toMatchSnapshot();
  });

  test("after a JSON-Patch update (incremental, not a re-send)", async () => {
    expect(
      await frameOfScene(
        scene({ highlight: [{ line: 2 }] }),
        [
          { op: "replace", path: "/root/highlight", value: [{ line: 3 }] },
          { op: "add", path: "/root/gutter", value: [{ line: 3, text: "now here" }] },
        ],
        60,
      ),
    ).toMatchSnapshot();
  });
});

describe("region segmentation (color-only changes captureCharFrame cannot see)", () => {
  const node = (overrides: Partial<CodeNode> = {}): CodeNode => ({
    type: "code",
    id: "n1",
    source: "abcdef",
    language: "rust",
    ...overrides,
  });

  test("a whole-line highlight makes the whole line one highlight segment", () => {
    const segs = codeSegments(node({ highlight: [{ line: 1 }] }));
    expect(segs[0]).toEqual([{ text: "abcdef", style: "highlight" }]);
  });

  test("a column span splits the line into plain / styled / plain segments", () => {
    const segs = codeSegments(node({ highlight: [{ line: 1, startCol: 2, endCol: 4 }] }));
    expect(segs[0]).toEqual([
      { text: "ab", style: undefined },
      { text: "cd", style: "highlight" },
      { text: "ef", style: undefined },
    ]);
  });

  test("dim is distinct from highlight in the segmentation", () => {
    const segs = codeSegments(node({ dim: [{ line: 1, startCol: 0, endCol: 3 }] }));
    expect(segs[0]?.[0]).toEqual({ text: "abc", style: "dim" });
  });

  test("highlight wins over dim where they overlap", () => {
    const segs = codeSegments(
      node({ dim: [{ line: 1 }], highlight: [{ line: 1, startCol: 2, endCol: 4 }] }),
    );
    expect(segs[0]).toEqual([
      { text: "ab", style: "dim" },
      { text: "cd", style: "highlight" },
      { text: "ef", style: "dim" },
    ]);
  });

  test("an out-of-bounds line contributes no styling (segments equal the plain line)", () => {
    const segs = codeSegments(node({ highlight: [{ line: 9 }] }));
    expect(segs[0]).toEqual([{ text: "abcdef", style: undefined }]);
  });

  test("an out-of-bounds column is clamped to the line, never throwing", () => {
    const segs = codeSegments(node({ highlight: [{ line: 1, startCol: 4, endCol: 999 }] }));
    expect(segs[0]).toEqual([
      { text: "abcd", style: undefined },
      { text: "ef", style: "highlight" },
    ]);
  });

  test("an empty source line yields no segments", () => {
    const segs = codeSegments(node({ source: "" }));
    expect(segs).toEqual([[]]);
  });
});

describe("degradation path golden frame", () => {
  test("the mechanical text outline (the T2 rung)", async () => {
    expect(
      await frameOfFloor(scene({ gutter: [{ line: 3, text: "the interesting line" }] }), 60),
    ).toMatchSnapshot();
  });
});

describe("edge cases (named)", () => {
  test("empty source renders without crashing", async () => {
    const frame = await frameOfScene(scene({ source: "" }), undefined, 40);
    expect(typeof frame).toBe("string");
  });

  test("a very long line renders without crashing (the surface owns wrapping/clipping)", async () => {
    const long = `let s = "${"x".repeat(500)}";`;
    const frame = await frameOfScene(
      scene({ source: long, highlight: [{ line: 1 }] }),
      undefined,
      40,
    );
    expect(typeof frame).toBe("string");
  });

  test("an out-of-bounds highlight line is dropped, not a crash (clamp/ignore per the doc)", async () => {
    // line 99 does not exist; startCol past the line is clamped. Render must succeed.
    const frame = await frameOfScene(
      scene({ highlight: [{ line: 99 }, { line: 1, startCol: 999, endCol: 1000 }] }),
      undefined,
      40,
    );
    expect(typeof frame).toBe("string");
  });

  test("an out-of-bounds region renders identically to no region (it contributes nothing)", async () => {
    const withOob = await frameOfScene(scene({ highlight: [{ line: 99 }] }), undefined, 40);
    const without = await frameOfScene(scene(), undefined, 40);
    expect(withOob).toBe(without);
  });
});

describe("interpreter patch refusal (degrade, never crash)", () => {
  test("a patch that produces an invalid Scene returns an error and leaves the live tree intact", async () => {
    const { renderer, renderOnce } = await setupRenderer(60, 12);
    try {
      const node = new SceneRenderable(renderer, scene());
      renderer.root.add(node);
      await renderOnce();
      const r = node.applyPatch([{ op: "remove", path: "/root/source" }]);
      expect(r.ok).toBe(false);
      // The live tree still has its source — the failed patch did not corrupt it.
      if (node.current.root.type === "code") expect(node.current.root.source).toBe(SRC);
    } finally {
      renderer.destroy();
    }
  });
});

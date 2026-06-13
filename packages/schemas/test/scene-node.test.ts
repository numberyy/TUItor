import { describe, expect, test } from "bun:test";
import { CodeRegion, SCENE_VERSION, type Scene, Scene as SceneSchema } from "@tuitor/schemas";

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

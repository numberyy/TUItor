import { describe, expect, test } from "bun:test";
import { applyScenePatch, type Scene, sceneTextOutline } from "@tuitor/schemas";

// The Scene JSON-Patch applier (plans/09). It is the shared substrate the daemon Canvas uses
// to track scene state and the renderer uses to apply updates incrementally — so daemon and
// renderer agree on the post-patch tree. A patch that does not resolve, or produces an
// invalid Scene, returns an error string the caller turns into a Refusal: never a silent
// no-op, never a crash.

const BASE: Scene = {
  version: 1,
  root: {
    type: "code",
    id: "n1",
    source: "let x = 1;\nlet y = 2;",
    language: "rust",
    highlight: [{ line: 1 }],
    gutter: [{ line: 2, text: "y unused" }],
  },
};

function expectOk(r: ReturnType<typeof applyScenePatch>): Scene {
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

describe("Happy-path ops", () => {
  test("replace updates a scalar field", () => {
    const next = expectOk(
      applyScenePatch(BASE, [{ op: "replace", path: "/root/source", value: "x" }]),
    );
    if (next.root.type === "code") expect(next.root.source).toBe("x");
  });

  test("add appends to an array", () => {
    const next = expectOk(
      applyScenePatch(BASE, [{ op: "add", path: "/root/highlight/-", value: { line: 2 } }]),
    );
    if (next.root.type === "code") expect(next.root.highlight?.length).toBe(2);
  });

  test("remove deletes an optional field", () => {
    const next = expectOk(applyScenePatch(BASE, [{ op: "remove", path: "/root/gutter" }]));
    if (next.root.type === "code") expect(next.root.gutter).toBeUndefined();
  });

  test("test op passes when the value matches and fails when it does not", () => {
    const pass = applyScenePatch(BASE, [{ op: "test", path: "/root/language", value: "rust" }]);
    expect(pass.ok).toBe(true);
    const fail = applyScenePatch(BASE, [{ op: "test", path: "/root/language", value: "ts" }]);
    expect(fail.ok).toBe(false);
  });

  test("a multi-op patch applies in order", () => {
    const next = expectOk(
      applyScenePatch(BASE, [
        { op: "replace", path: "/root/language", value: "ts" },
        { op: "replace", path: "/root/source", value: "const x = 1" },
      ]),
    );
    if (next.root.type === "code") {
      expect(next.root.language).toBe("ts");
      expect(next.root.source).toBe("const x = 1");
    }
  });
});

describe("Refusal-shaped error paths", () => {
  test("a nonexistent path is an error, never a silent no-op", () => {
    const r = applyScenePatch(BASE, [{ op: "replace", path: "/root/missing", value: 1 }]);
    expect(r.ok).toBe(false);
  });

  test("a malformed JSON pointer is an error", () => {
    const r = applyScenePatch(BASE, [{ op: "replace", path: "root/source", value: "x" }]);
    expect(r.ok).toBe(false);
  });

  test("an array index out of range is an error", () => {
    const r = applyScenePatch(BASE, [
      { op: "replace", path: "/root/highlight/9", value: { line: 1 } },
    ]);
    expect(r.ok).toBe(false);
  });

  test("removing the document root is an error", () => {
    const r = applyScenePatch(BASE, [{ op: "remove", path: "" }]);
    expect(r.ok).toBe(false);
  });

  test("a patch that produces an invalid Scene (unknown node type) is an error", () => {
    const r = applyScenePatch(BASE, [{ op: "replace", path: "/root/type", value: "graph" }]);
    expect(r.ok).toBe(false);
  });

  test("removing a required field produces an invalid Scene and errors", () => {
    const r = applyScenePatch(BASE, [{ op: "remove", path: "/root/source" }]);
    expect(r.ok).toBe(false);
  });

  test("a failed op leaves the caller's tree untouched (clone discipline)", () => {
    const before = JSON.stringify(BASE);
    applyScenePatch(BASE, [{ op: "remove", path: "/root/source" }]);
    expect(JSON.stringify(BASE)).toBe(before);
  });
});

describe("Text outline degradation", () => {
  test("the outline is the source with inline gutter notes", () => {
    expect(sceneTextOutline(BASE)).toBe("let x = 1;\nlet y = 2;  // y unused");
  });

  test("an empty-source scene degrades to an empty outline, never a crash", () => {
    const empty: Scene = {
      version: 1,
      root: { type: "code", id: "e", source: "", language: "rust" },
    };
    expect(sceneTextOutline(empty)).toBe("");
  });

  // v2 catalog nodes each have a mechanical outline rule (the T2 rung must always land). These pin
  // the shape of each so the degradation never crashes and always carries the structure as text.
  const outlineOf = (root: Scene["root"]): string => sceneTextOutline({ version: 1, root });

  test("a tree node degrades to an indented label tree", () => {
    expect(
      outlineOf({
        type: "tree",
        id: "t",
        root: {
          id: "r",
          label: "root",
          children: [{ id: "a", label: "a", state: "highlight" }],
        },
      }),
    ).toBe("root\n  a [highlighted]");
  });

  test("a causal-loop node degrades to signed edges + a loop badge", () => {
    expect(
      outlineOf({
        type: "causal-loop",
        id: "cl",
        nodes: [
          { id: "b", label: "Births" },
          { id: "p", label: "Pop" },
        ],
        edges: [{ from: "b", to: "p", polarity: "positive", loop: "R1" }],
        loops: [{ id: "R1", kind: "reinforcing" }],
      }),
    ).toBe("Births --+--> Pop {R1}\nloop R1 [R]");
  });

  test("a sequence-diagram node degrades to ordered messages", () => {
    expect(
      outlineOf({
        type: "sequence-diagram",
        id: "s",
        participants: [
          { id: "c", label: "CLI" },
          { id: "d", label: "daemon" },
        ],
        messages: [{ from: "c", to: "d", label: "dispatch", kind: "sync" }],
      }),
    ).toBe("CLI -> daemon: dispatch");
  });

  test("a timeline node degrades sorted by ordinate with spans", () => {
    expect(
      outlineOf({
        type: "timeline",
        id: "tl",
        lanes: [{ id: "e", label: "Events" }],
        events: [
          { lane: "e", at: 1945, label: "end" },
          { lane: "e", at: 1939, end: 1945, label: "war" },
        ],
      }),
    ).toBe("[Events] 1939–1945: war\n[Events] 1945: end");
  });

  test("a comparison-table node degrades to an aligned grid", () => {
    expect(
      outlineOf({
        type: "comparison-table",
        id: "ct",
        subjects: ["Array"],
        criteria: ["access"],
        cells: [[{ text: "O(1)" }]],
      }),
    ).toBe("        Array\naccess  O(1)");
  });

  test("a heatmap node degrades to labeled rows", () => {
    expect(
      outlineOf({
        type: "heatmap",
        id: "h",
        values: [[1, 2]],
        rowLabels: ["r0"],
        colLabels: ["x", "y"],
      }),
    ).toBe("columns: x y\nr0: 1 2");
  });

  test("a heatmap cursor brackets its cell in the outline (G12 — the dot survives degradation)", () => {
    expect(
      outlineOf({
        type: "heatmap",
        id: "h",
        values: [[1, 2]],
        rowLabels: ["r0"],
        colLabels: ["x", "y"],
        cursor: { row: 0, col: 1 },
      }),
    ).toBe("columns: x y\nr0: 1 [2]");
  });
});

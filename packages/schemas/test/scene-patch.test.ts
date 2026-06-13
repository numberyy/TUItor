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
});

import { z } from "zod";

// Scene DSL v1 (plans/09), restricted to the v0.1 ration: the `code` node only
// (roadmap 01). No steps, no gates, no other node types. Discriminated union on `type`
// so appended nodes are additive and unknown types fail parse. Updates are JSON-Patch
// against the tree, never full re-emission; every Scene degrades to a mechanical text
// outline with no model available (the T2 rung of the degradation ladder).

export const SCENE_VERSION = 1;

// A region of source addressed by line (1-based) and optional column span.
export const CodeRegion = z.object({
  line: z.number().int().positive(),
  startCol: z.number().int().nonnegative().optional(),
  endCol: z.number().int().nonnegative().optional(),
});
export type CodeRegion = z.infer<typeof CodeRegion>;

export const GutterAnnotation = z.object({
  line: z.number().int().positive(),
  text: z.string(),
});
export type GutterAnnotation = z.infer<typeof GutterAnnotation>;

export const CodeNode = z.object({
  type: z.literal("code"),
  id: z.string(),
  source: z.string(),
  language: z.string(),
  highlight: z.array(CodeRegion).optional(),
  dim: z.array(CodeRegion).optional(),
  gutter: z.array(GutterAnnotation).optional(),
});
export type CodeNode = z.infer<typeof CodeNode>;

// v1 catalog. Appended-to, never overloaded; unknown `type` fails parse.
export const SceneNode = z.discriminatedUnion("type", [CodeNode]);
export type SceneNode = z.infer<typeof SceneNode>;

export const Scene = z.object({
  version: z.literal(SCENE_VERSION),
  root: SceneNode,
});
export type Scene = z.infer<typeof Scene>;

// JSON-Patch (RFC 6902) operation against the scene tree. Scene updates are patches,
// never full re-emission (plans/09).
const PatchPath = z.string();
export const ScenePatchOp = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), path: PatchPath, value: z.unknown() }),
  z.object({ op: z.literal("remove"), path: PatchPath }),
  z.object({ op: z.literal("replace"), path: PatchPath, value: z.unknown() }),
  z.object({ op: z.literal("move"), from: PatchPath, path: PatchPath }),
  z.object({ op: z.literal("copy"), from: PatchPath, path: PatchPath }),
  z.object({ op: z.literal("test"), path: PatchPath, value: z.unknown() }),
]);
export type ScenePatchOp = z.infer<typeof ScenePatchOp>;

export const ScenePatch = z.array(ScenePatchOp);
export type ScenePatch = z.infer<typeof ScenePatch>;

// Apply a JSON-Patch (RFC 6902) to a Scene tree, returning the new tree or a plain error
// string the caller turns into a Refusal. Scene updates are patches, never full re-emission
// (plans/09): the daemon tracks state with this so `snapshot` can echo the running version,
// and the renderer applies the same ops incrementally — never a full re-send. The applier is
// deliberately minimal: it operates on the parsed Scene as plain JSON, then the caller
// re-parses against `Scene` so a patch that produces an invalid tree (unknown node type, a
// removed required field) refuses at the schema, not deep in the renderer. A path that does
// not resolve is an error, never a silent no-op — the edge cases (nonexistent path, patch
// after the node is gone) must each refuse.
export type PatchResult = { ok: true; value: Scene } | { ok: false; error: string };

export function applyScenePatch(scene: Scene, patch: ScenePatch): PatchResult {
  // Deep clone via JSON so ops never mutate the caller's tree (a failed op leaves no trace).
  let doc = JSON.parse(JSON.stringify(scene)) as unknown;
  for (const op of patch) {
    const r = applyOp(doc, op);
    if (!r.ok) return r;
    doc = r.value;
  }
  const reparsed = Scene.safeParse(doc);
  if (!reparsed.success) {
    return { ok: false, error: `patch produced an invalid Scene: ${reparsed.error.message}` };
  }
  return { ok: true, value: reparsed.data };
}

type OpResult = { ok: true; value: unknown } | { ok: false; error: string };

// RFC 6902 pointer: "/a/b/0" -> ["a","b","0"], with ~1 -> "/" and ~0 -> "~" unescaped.
function parsePointer(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) return [`__invalid__:${path}`];
  return path
    .slice(1)
    .split("/")
    .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function resolveParent(
  doc: unknown,
  tokens: string[],
): { parent: unknown; key: string } | { error: string } {
  if (tokens.length === 0) return { error: "cannot address the document root" };
  let node: unknown = doc;
  for (const t of tokens.slice(0, -1)) {
    if (t.startsWith("__invalid__:")) return { error: `malformed JSON pointer ${t.slice(12)}` };
    if (Array.isArray(node)) {
      const i = Number(t);
      if (!Number.isInteger(i) || i < 0 || i >= node.length)
        return { error: `path index ${t} out of range` };
      node = node[i];
    } else if (node && typeof node === "object" && t in (node as object)) {
      node = (node as Record<string, unknown>)[t];
    } else {
      return { error: `path segment ${t} does not exist` };
    }
  }
  return { parent: node, key: tokens[tokens.length - 1] as string };
}

function getAt(doc: unknown, path: string): OpResult {
  const tokens = parsePointer(path);
  if (tokens.length === 0) return { ok: true, value: doc };
  const r = resolveParent(doc, tokens);
  if ("error" in r) return { ok: false, error: r.error };
  const { parent, key } = r;
  if (Array.isArray(parent)) {
    const i = Number(key);
    if (!Number.isInteger(i) || i < 0 || i >= parent.length)
      return { ok: false, error: `index ${key} out of range` };
    return { ok: true, value: parent[i] };
  }
  if (parent && typeof parent === "object" && key in (parent as object))
    return { ok: true, value: (parent as Record<string, unknown>)[key] };
  return { ok: false, error: `path ${path} does not exist` };
}

function setAt(doc: unknown, path: string, value: unknown, mode: "add" | "replace"): OpResult {
  const tokens = parsePointer(path);
  if (tokens.length === 0) return { ok: true, value };
  const r = resolveParent(doc, tokens);
  if ("error" in r) return { ok: false, error: r.error };
  const { parent, key } = r;
  if (Array.isArray(parent)) {
    if (key === "-") {
      if (mode === "replace") return { ok: false, error: "cannot replace at array end '-'" };
      parent.push(value);
      return { ok: true, value: doc };
    }
    const i = Number(key);
    if (!Number.isInteger(i) || i < 0 || i > parent.length)
      return { ok: false, error: `index ${key} out of range` };
    if (mode === "replace") {
      if (i >= parent.length) return { ok: false, error: `index ${key} does not exist` };
      parent[i] = value;
    } else {
      parent.splice(i, 0, value);
    }
    return { ok: true, value: doc };
  }
  if (parent && typeof parent === "object") {
    if (mode === "replace" && !(key in (parent as object)))
      return { ok: false, error: `path ${path} does not exist` };
    (parent as Record<string, unknown>)[key] = value;
    return { ok: true, value: doc };
  }
  return { ok: false, error: `cannot set ${path}: parent is not a container` };
}

function removeAt(doc: unknown, path: string): OpResult {
  const tokens = parsePointer(path);
  if (tokens.length === 0) return { ok: false, error: "cannot remove the document root" };
  const r = resolveParent(doc, tokens);
  if ("error" in r) return { ok: false, error: r.error };
  const { parent, key } = r;
  if (Array.isArray(parent)) {
    const i = Number(key);
    if (!Number.isInteger(i) || i < 0 || i >= parent.length)
      return { ok: false, error: `index ${key} out of range` };
    parent.splice(i, 1);
    return { ok: true, value: doc };
  }
  if (parent && typeof parent === "object" && key in (parent as object)) {
    delete (parent as Record<string, unknown>)[key];
    return { ok: true, value: doc };
  }
  return { ok: false, error: `path ${path} does not exist` };
}

function applyOp(doc: unknown, op: ScenePatchOp): OpResult {
  switch (op.op) {
    case "add":
      return setAt(doc, op.path, op.value, "add");
    case "replace":
      return setAt(doc, op.path, op.value, "replace");
    case "remove":
      return removeAt(doc, op.path);
    case "test": {
      const got = getAt(doc, op.path);
      if (!got.ok) return got;
      return JSON.stringify(got.value) === JSON.stringify(op.value)
        ? { ok: true, value: doc }
        : { ok: false, error: `test at ${op.path} failed` };
    }
    case "move":
    case "copy": {
      const src = getAt(doc, op.from);
      if (!src.ok) return src;
      const value = JSON.parse(JSON.stringify(src.value));
      if (op.op === "move") {
        const removed = removeAt(doc, op.from);
        if (!removed.ok) return removed;
      }
      return setAt(doc, op.path, value, "add");
    }
  }
}

// Mechanical text-outline degradation (plans/09): the interpreter can always render a
// Scene as plain text with no model available. For the v1 `code` node the outline is
// the source itself plus its gutter annotations.
export function sceneTextOutline(scene: Scene): string {
  const node = scene.root;
  const gutter = new Map((node.gutter ?? []).map((a) => [a.line, a.text]));
  return node.source
    .split("\n")
    .map((text, i) => {
      const note = gutter.get(i + 1);
      return note ? `${text}  // ${note}` : text;
    })
    .join("\n");
}

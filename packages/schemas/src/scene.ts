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

// The theme color roles a span/node may name (plans/09: "color roles from the theme, not raw
// colors"). Mirrors the renderer's ThemeRole vocabulary; kept as a string enum here so the
// schema never depends on the renderer package. A raw hex/color is not a valid role.
export const ThemeRole = z.enum(["text", "muted", "accent", "correct", "wrong", "border", "title"]);
export type ThemeRole = z.infer<typeof ThemeRole>;

// A drawing-node element's emphasis state, patched by id. Highlight wins over dim at render
// time (attention beats de-emphasis); `normal` is the unstyled default.
export const NodeState = z.enum(["normal", "highlight", "dim"]);
export type NodeState = z.infer<typeof NodeState>;

// text node: styled spans. `emphasis` is structural weight (strong/dim/code), `role` is a
// theme color role — never a raw color (the agent describes intent, the theme owns the hex).
export const TextSpan = z
  .object({
    text: z.string(),
    emphasis: z.enum(["strong", "dim", "code"]).optional(),
    role: ThemeRole.optional(),
  })
  .strict();
export type TextSpan = z.infer<typeof TextSpan>;

export const TextNode = z
  .object({
    type: z.literal("text"),
    id: z.string(),
    spans: z.array(TextSpan),
  })
  .strict();
export type TextNode = z.infer<typeof TextNode>;

// graph node: nodes + edges, auto-laid-out by the interpreter (tree or dag). The agent gives
// structure and per-element state only — no x/y/width anywhere (that is the interpreter's).
export const GraphVertex = z
  .object({ id: z.string(), label: z.string(), state: NodeState.optional() })
  .strict();
export type GraphVertex = z.infer<typeof GraphVertex>;

export const GraphEdge = z
  .object({
    from: z.string(),
    to: z.string(),
    label: z.string().optional(),
    state: NodeState.optional(),
  })
  .strict();
export type GraphEdge = z.infer<typeof GraphEdge>;

export const GraphNode = z
  .object({
    type: z.literal("graph"),
    id: z.string(),
    layout: z.enum(["tree", "dag"]),
    nodes: z.array(GraphVertex),
    edges: z.array(GraphEdge),
  })
  .strict();
export type GraphNode = z.infer<typeof GraphNode>;

// table node: header columns and rows of emphasis-bearing cells. The interpreter aligns the
// columns; the agent supplies no widths.
export const TableColumn = z.object({ header: z.string() }).strict();
export type TableColumn = z.infer<typeof TableColumn>;

export const TableCell = z
  .object({ text: z.string(), emphasis: z.enum(["strong", "dim", "code"]).optional() })
  .strict();
export type TableCell = z.infer<typeof TableCell>;

export const TableNode = z
  .object({
    type: z.literal("table"),
    id: z.string(),
    columns: z.array(TableColumn),
    rows: z.array(z.array(TableCell)),
  })
  .strict();
export type TableNode = z.infer<typeof TableNode>;

// chart node: data series in, braille/bar rendering decided entirely by the interpreter.
export const ChartSeries = z
  .object({ name: z.string().optional(), points: z.array(z.number()) })
  .strict();
export type ChartSeries = z.infer<typeof ChartSeries>;

export const ChartNode = z
  .object({
    type: z.literal("chart"),
    id: z.string(),
    kind: z.enum(["line", "bar"]),
    series: z.array(ChartSeries),
    xLabels: z.array(z.string()).optional(),
  })
  .strict();
export type ChartNode = z.infer<typeof ChartNode>;

// box node: a flex container of child nodes. `children` recurses through the whole catalog
// (a box may nest boxes), so only that field is lazy — the node itself stays a discriminable
// object so it can sit in the `type` union below. `SceneNode` is declared above the schema so
// the recursive type resolves; Zod's output is asserted to it. Direction/gap/border/title are
// layout *intent* — the interpreter maps them onto Yoga; no geometry (x/y/width) ever appears.
export type SceneNode = CodeNode | BoxNode | TextNode | GraphNode | TableNode | ChartNode;

export interface BoxNode {
  type: "box";
  id: string;
  direction: "row" | "column";
  gap?: number;
  border?: boolean;
  title?: string;
  children: SceneNode[];
}

export const BoxNode = z
  .object({
    type: z.literal("box"),
    id: z.string(),
    direction: z.enum(["row", "column"]),
    gap: z.number().int().nonnegative().optional(),
    border: z.boolean().optional(),
    title: z.string().optional(),
    children: z.lazy(() => z.array(SceneNode)),
  })
  .strict();

// v1 catalog. Appended-to, never overloaded; unknown `type` fails parse. The box node's
// `children` recurse through this same union, so a Scene is a tree of catalog nodes top to
// bottom.
export const SceneNode = z.discriminatedUnion("type", [
  CodeNode,
  BoxNode,
  TextNode,
  GraphNode,
  TableNode,
  ChartNode,
]) as unknown as z.ZodType<SceneNode>;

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

// A Scene step: a named cumulative patch from the PREVIOUS step's state, optionally a `gate`
// referencing an Item. Gate *enforcement* is the Registrar's (advancing past a gate requires
// an attempt Signal); the schema only carries the reference. next/prev is renderer-local.
export const Step = z
  .object({
    name: z.string(),
    patch: ScenePatch,
    gate: z.object({ item: z.string() }).strict().optional(),
  })
  .strict();
export type Step = z.infer<typeof Step>;

export const Scene = z.object({
  version: z.literal(SCENE_VERSION),
  root: SceneNode,
  steps: z.array(Step).optional(),
});
export type Scene = z.infer<typeof Scene>;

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

// Fold a Scene's steps 0..index over its base state (plans/09). Base-state convention:
// index < 0 (use -1) is *before any step* — the Scene as authored. index i (0-based) is the
// state after steps[0..i]'s cumulative patches have applied in order. An index past the last
// step is an error (out of range), never a clamp. A patch that fails mid-fold returns that
// error — never a partial tree (the caller degrades; it never renders a half-applied state).
export function sceneAtStep(scene: Scene, index: number): PatchResult {
  const base: Scene = { version: scene.version, root: scene.root };
  if (index < 0) return { ok: true, value: base };
  const steps = scene.steps ?? [];
  if (index >= steps.length) {
    return { ok: false, error: `step index ${index} out of range (${steps.length} steps)` };
  }
  let cur = base;
  for (let i = 0; i <= index; i++) {
    const step = steps[i] as Step;
    const applied = applyScenePatch(cur, step.patch);
    if (!applied.ok) return { ok: false, error: `step ${i} (${step.name}): ${applied.error}` };
    cur = applied.value;
  }
  return { ok: true, value: cur };
}

// Mechanical text-outline degradation (plans/09): the interpreter can always render a Scene
// as plain text with no model available (the T2 rung of the degradation ladder). Each node
// type has a fixed, mechanical rule — no model, no layout heuristics. With steps, the outline
// renders the folded state at `throughStep` (base = before any step, the default), then lists
// the remaining steps; a gate step past `throughStep` renders as the linked Item's prompt and
// the steps after it are withheld (gated content the learner has not unlocked by attempting is
// not in the outline — plans/09's honest gate degradation). The gate's prompt text comes from an
// optional `gatePrompt(item)` resolver: this package stays pure (it never reads a DB), so the
// caller that has the Item — the daemon at the snapshot level — supplies the lookup; absent it,
// or for an unknown Item, the gate degrades to its Item id placeholder.
export function sceneTextOutline(
  scene: Scene,
  opts?: { throughStep?: number; gatePrompt?: (item: string) => string | undefined },
): string {
  const through = opts?.throughStep ?? -1;
  const at = sceneAtStep(scene, through);
  // A non-folding base/through index can fail (a malformed step); degrade honestly to the
  // base outline rather than crash — the floor must always produce something.
  const folded = at.ok ? at.value : { version: scene.version, root: scene.root };
  const lines = [nodeOutline(folded.root, 0)];

  const steps = scene.steps ?? [];
  for (let i = through + 1; i < steps.length; i++) {
    const step = steps[i] as Step;
    if (step.gate) {
      const prompt = opts?.gatePrompt?.(step.gate.item);
      lines.push(prompt ? `[gate: predict — ${prompt}]` : `[gate: predict — ${step.gate.item}]`);
      break; // content past an unattempted gate is withheld from the outline
    }
    lines.push(`▸ step: ${step.name}`);
  }
  return lines.join("\n");
}

const EMPHASIS_MARK: Record<NonNullable<TextSpan["emphasis"]>, [string, string]> = {
  strong: ["*", "*"],
  dim: ["", ""],
  code: ["`", "`"],
};

// One node's mechanical outline at the given indent depth. Box recurses under its title;
// drawing nodes (graph/table/chart) summarize their data structure in plain text.
function nodeOutline(node: SceneNode, depth: number): string {
  const pad = "  ".repeat(depth);
  switch (node.type) {
    case "code": {
      const gutter = new Map((node.gutter ?? []).map((a) => [a.line, a.text]));
      return node.source
        .split("\n")
        .map((text, i) => {
          const note = gutter.get(i + 1);
          return pad + (note ? `${text}  // ${note}` : text);
        })
        .join("\n");
    }
    case "text":
      return (
        pad +
        node.spans
          .map((s) => {
            const [open, close] = EMPHASIS_MARK[s.emphasis ?? "dim"] ?? ["", ""];
            return s.emphasis ? `${open}${s.text}${close}` : s.text;
          })
          .join("")
      );
    case "box": {
      const head = `${pad}${node.title ?? "box"}`;
      const kids = node.children.map((c) => nodeOutline(c, depth + 1));
      return [head, ...kids].join("\n");
    }
    case "graph": {
      const labelOf = new Map(node.nodes.map((n) => [n.id, n] as const));
      const mark = (id: string): string => {
        const v = labelOf.get(id);
        if (!v) return id;
        const tag = v.state === "highlight" ? " [highlighted]" : v.state === "dim" ? " [dim]" : "";
        return `${v.label}${tag}`;
      };
      const rows = node.edges.map((e) => {
        const via = e.label ? ` (${e.label})` : "";
        const tag = e.state === "highlight" ? " [highlighted]" : e.state === "dim" ? " [dim]" : "";
        return `${pad}${mark(e.from)} -> ${mark(e.to)}${via}${tag}`;
      });
      return rows.length > 0 ? rows.join("\n") : node.nodes.map((n) => pad + mark(n.id)).join("\n");
    }
    case "table": {
      const headers = node.columns.map((c) => c.header);
      const body = node.rows.map((r) => r.map((c) => c.text));
      const widths = headers.map((h, i) =>
        Math.max(h.length, ...body.map((r) => (r[i] ?? "").length)),
      );
      const fmt = (cells: string[]): string =>
        pad +
        cells
          .map((c, i) => c.padEnd(widths[i] ?? 0))
          .join("  ")
          .trimEnd();
      return [fmt(headers), ...body.map(fmt)].join("\n");
    }
    case "chart": {
      return node.series
        .map((s, i) => {
          const name = s.name ?? `series ${i + 1}`;
          if (s.points.length === 0) return `${pad}${name}: (no data)`;
          const min = Math.min(...s.points);
          const max = Math.max(...s.points);
          const last = s.points[s.points.length - 1];
          return `${pad}${name} [${node.kind}]: min ${min}, max ${max}, last ${last}`;
        })
        .join("\n");
    }
  }
}

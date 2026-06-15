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

// Structural weight on text-bearing cells: strong/dim/code. Shared by spans and table cells;
// the theme owns the rendering, the agent only names the intent.
export const Emphasis = z.enum(["strong", "dim", "code"]);
export type Emphasis = z.infer<typeof Emphasis>;

// text node: styled spans. `emphasis` is structural weight (strong/dim/code), `role` is a
// theme color role — never a raw color (the agent describes intent, the theme owns the hex).
export const TextSpan = z
  .object({
    text: z.string(),
    emphasis: Emphasis.optional(),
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

export const TableCell = z.object({ text: z.string(), emphasis: Emphasis.optional() }).strict();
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

// --- v2 catalog additions (adaptive-canvas scope §4): the knowledge→visual taxonomy's missing
// shapes. Each is deterministic (structure + per-element state only, never geometry), `.strict()`
// so a stray x/y/width is refused, and has a mechanical text-outline rule in `nodeOutline` (the T2
// degradation rung). Appended to the discriminated union — an unknown `type` still fails parse.
// The existing `graph` node stays the general tree/dag node-link primitive; these add the richer,
// purpose-shaped diagrams the agent reaches for by the *question* it is answering.

// diagram node: a general node-link diagram laid out by the interpreter (`force` = spring layout,
// `layered` = Sugiyama-style ranks). Where `graph` is tree/dag, this is the free relational/network
// shape (concept maps, dependency graphs). Reuses GraphVertex/GraphEdge — same no-geometry contract.
export const DiagramNode = z
  .object({
    type: z.literal("diagram"),
    id: z.string(),
    layout: z.enum(["force", "layered"]),
    nodes: z.array(GraphVertex),
    edges: z.array(GraphEdge),
  })
  .strict();
export type DiagramNode = z.infer<typeof DiagramNode>;

// tree node: an explicit parent→children hierarchy (the interpreter draws the ASCII tree). Distinct
// from `graph` layout:"tree" in that the structure is nested by construction, not edge-inferred, so
// file trees / syntax trees / org charts are expressed directly. Recursive children are lazy; the
// node stays discriminable for the union. `state` flags emphasis like every drawing node.
export type TreeNodeItem = {
  id: string;
  label: string;
  state?: NodeState;
  children?: TreeNodeItem[];
};

export const TreeNodeItem: z.ZodType<TreeNodeItem> = z.lazy(() =>
  z
    .object({
      id: z.string(),
      label: z.string(),
      state: NodeState.optional(),
      children: z.array(TreeNodeItem).optional(),
    })
    .strict(),
);

export const TreeNode = z
  .object({
    type: z.literal("tree"),
    id: z.string(),
    root: TreeNodeItem,
  })
  .strict();
export type TreeNode = z.infer<typeof TreeNode>;

// state-diagram node: a finite-state machine. `states` are the nodes (one may be `state:"highlight"`
// to mark the active state — the highlightable active node §4 names); `transitions` are labeled,
// directed edges (the triggering event/condition is the label). The interpreter lays it out; the
// agent supplies no geometry. `initial` names the start state by id (optional — drawn as an entry mark).
export const StateNode = z
  .object({ id: z.string(), label: z.string(), state: NodeState.optional() })
  .strict();
export type StateNode = z.infer<typeof StateNode>;

export const StateTransition = z
  .object({
    from: z.string(),
    to: z.string(),
    label: z.string().optional(),
    state: NodeState.optional(),
  })
  .strict();
export type StateTransition = z.infer<typeof StateTransition>;

export const StateDiagramNode = z
  .object({
    type: z.literal("state-diagram"),
    id: z.string(),
    initial: z.string().optional(),
    states: z.array(StateNode),
    transitions: z.array(StateTransition),
  })
  .strict();
export type StateDiagramNode = z.infer<typeof StateDiagramNode>;

// causal-loop node (systems thinking): nodes are variables, edges carry a polarity (`+` same-
// direction, `−` opposite-direction) and optionally a loop id, and `loops` label each feedback loop
// as Reinforcing (R) or Balancing (B). The agent describes the causal structure; the interpreter
// draws the signed arrows and loop badges. No geometry.
export const CausalEdge = z
  .object({
    from: z.string(),
    to: z.string(),
    // The link polarity: same-direction (+) or opposite-direction (−) influence. A required field —
    // an unsigned causal edge is meaningless in a causal-loop diagram, so it must be stated.
    polarity: z.enum(["positive", "negative"]),
    // Which feedback loop this edge belongs to (matches a CausalLoop id), optional for non-loop links.
    loop: z.string().optional(),
    label: z.string().optional(),
    state: NodeState.optional(),
  })
  .strict();
export type CausalEdge = z.infer<typeof CausalEdge>;

export const CausalLoop = z
  .object({
    id: z.string(),
    // Reinforcing (R, runaway) or Balancing (B, goal-seeking) — the two feedback-loop kinds.
    kind: z.enum(["reinforcing", "balancing"]),
    label: z.string().optional(),
  })
  .strict();
export type CausalLoop = z.infer<typeof CausalLoop>;

export const CausalLoopNode = z
  .object({
    type: z.literal("causal-loop"),
    id: z.string(),
    nodes: z.array(GraphVertex),
    edges: z.array(CausalEdge),
    loops: z.array(CausalLoop).optional(),
  })
  .strict();
export type CausalLoopNode = z.infer<typeof CausalLoopNode>;

// flow node (flow / Sankey): width-proportional flows between nodes. Each link carries a `value`
// (non-negative magnitude) the interpreter maps to band width; the agent supplies magnitudes, never
// widths. Suits energy/material/traffic flow and proportional process diagrams.
export const FlowLink = z
  .object({
    from: z.string(),
    to: z.string(),
    value: z.number().nonnegative(),
    label: z.string().optional(),
    state: NodeState.optional(),
  })
  .strict();
export type FlowLink = z.infer<typeof FlowLink>;

export const FlowNode = z
  .object({
    type: z.literal("flow"),
    id: z.string(),
    nodes: z.array(GraphVertex),
    links: z.array(FlowLink),
  })
  .strict();
export type FlowNode = z.infer<typeof FlowNode>;

// sequence-diagram node (the codebase request-trace shape §3e): ordered messages between
// participants (lifelines). `participants` are the columns, in order; `messages` are arrows in
// temporal order, each `sync`/`async`/`return`. The interpreter draws the lifelines + arrows; the
// agent supplies the ordered interaction, no geometry.
export const SequenceParticipant = z.object({ id: z.string(), label: z.string() }).strict();
export type SequenceParticipant = z.infer<typeof SequenceParticipant>;

export const SequenceMessage = z
  .object({
    from: z.string(),
    to: z.string(),
    label: z.string(),
    kind: z.enum(["sync", "async", "return"]).optional(),
    state: NodeState.optional(),
  })
  .strict();
export type SequenceMessage = z.infer<typeof SequenceMessage>;

export const SequenceDiagramNode = z
  .object({
    type: z.literal("sequence-diagram"),
    id: z.string(),
    participants: z.array(SequenceParticipant),
    messages: z.array(SequenceMessage),
  })
  .strict();
export type SequenceDiagramNode = z.infer<typeof SequenceDiagramNode>;

// timeline node: events placed in time across one or more lanes (the Events-vs-Trends lanes §3e).
// Each event names its lane by id and carries an `at` ordinate (a unitless position the interpreter
// scales — year, step, ms; the agent owns the scale's meaning, the interpreter owns the pixels) and
// an optional `end` for spans/trends. The playhead/scrub is a renderer concern (animation-transport),
// not in the data.
export const TimelineLane = z.object({ id: z.string(), label: z.string() }).strict();
export type TimelineLane = z.infer<typeof TimelineLane>;

export const TimelineEvent = z
  .object({
    lane: z.string(),
    at: z.number(),
    end: z.number().optional(),
    label: z.string(),
    state: NodeState.optional(),
  })
  .strict();
export type TimelineEvent = z.infer<typeof TimelineEvent>;

export const TimelineNode = z
  .object({
    type: z.literal("timeline"),
    id: z.string(),
    lanes: z.array(TimelineLane),
    events: z.array(TimelineEvent),
  })
  .strict();
export type TimelineNode = z.infer<typeof TimelineNode>;

// heatmap node: a dense matrix of values the interpreter renders as a truecolor grid (matrix/density
// §3c). `values` is row-major; rows must be rectangular (the interpreter assumes a grid). Row/column
// labels are optional. The agent supplies the numbers; the interpreter owns the color scale. No
// geometry — the cell size is the renderer's.
// `cursor` (G12, additive — SCENE_VERSION unchanged) is the "you are here" cell on the surface: the
// renderer rings/marks the cell at {row,col} so a manipulable-param slider can patch it and the
// learner literally watches the dot move across the loss surface (the promised "dot on the surface").
// Optional + out-of-bounds is dropped (never a crash), so every prior heatmap parses unchanged.
export const HeatmapCursor = z.object({ row: z.number().int(), col: z.number().int() }).strict();
export type HeatmapCursor = z.infer<typeof HeatmapCursor>;

export const HeatmapNode = z
  .object({
    type: z.literal("heatmap"),
    id: z.string(),
    values: z.array(z.array(z.number())),
    rowLabels: z.array(z.string()).optional(),
    colLabels: z.array(z.string()).optional(),
    cursor: HeatmapCursor.optional(),
  })
  .strict();
export type HeatmapNode = z.infer<typeof HeatmapNode>;

// comparison-table node: a table specialized for side-by-side comparison — the row dimensions down
// the left, the things-compared across the top, and per-cell emphasis to mark winners/differences.
// Distinct from the plain `table` node (free rows): here `criteria` are the row headers and `subjects`
// the column headers, so the interpreter can align and (later) highlight the differing cells. The
// cells grid is criteria-major: cells[i][j] is criterion i for subject j.
export const ComparisonCell = z
  .object({ text: z.string(), emphasis: Emphasis.optional() })
  .strict();
export type ComparisonCell = z.infer<typeof ComparisonCell>;

export const ComparisonTableNode = z
  .object({
    type: z.literal("comparison-table"),
    id: z.string(),
    subjects: z.array(z.string()),
    criteria: z.array(z.string()),
    cells: z.array(z.array(ComparisonCell)),
  })
  .strict();
export type ComparisonTableNode = z.infer<typeof ComparisonTableNode>;

// box node: a flex container of child nodes. `children` recurses through the whole catalog
// (a box may nest boxes), so only that field is lazy — the node itself stays a discriminable
// object so it can sit in the `type` union below. `SceneNode` is declared above the schema so
// the recursive type resolves; Zod's output is asserted to it. Direction/gap/border/title are
// layout *intent* — the interpreter maps them onto Yoga; no geometry (x/y/width) ever appears.
export type SceneNode =
  | CodeNode
  | BoxNode
  | TextNode
  | GraphNode
  | TableNode
  | ChartNode
  | DiagramNode
  | TreeNode
  | StateDiagramNode
  | CausalLoopNode
  | FlowNode
  | SequenceDiagramNode
  | TimelineNode
  | HeatmapNode
  | ComparisonTableNode;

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
  DiagramNode,
  TreeNode,
  StateDiagramNode,
  CausalLoopNode,
  FlowNode,
  SequenceDiagramNode,
  TimelineNode,
  HeatmapNode,
  ComparisonTableNode,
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
// `reveal` (S2 engagement law, additive — SCENE_VERSION unchanged) marks a CONSEQUENTIAL reveal:
// the step that uncovers the answer/outcome the learner should predict FIRST. The daemon's mount
// precondition refuses a teaching scene whose `reveal` step is not guarded by a prior prediction
// gate, so predict-then-reveal is ENFORCED, not hoped-for — a watched reveal (the weakest mode) is
// not mountable as a lesson. Optional + default-false at the reader, so every prior Scene still
// parses and ungated display scenes are unaffected.
export const Step = z
  .object({
    name: z.string(),
    patch: ScenePatch,
    gate: z.object({ item: z.string() }).strict().optional(),
    reveal: z.boolean().optional(),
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
  opts?: {
    throughStep?: number;
    gatePrompt?: (item: string) => string | undefined;
    // An EXTENSION-node outline resolver (roadmap 06 "The installed rung"). The frozen catalog has no
    // case for an installed extension's node type, so the schema cannot know its real outline — the
    // renderer, which carries the registered extension renderers, supplies this hook so a DEGRADED
    // extension node lands on its OWN outline text (`venn: a ∩ b`) instead of the bare `[type]` floor.
    // Pure (this package never reaches the renderer): absent, or undefined for a type, falls to `[type]`.
    extensionOutline?: (node: SceneNode) => string | undefined;
  },
): string {
  const through = opts?.throughStep ?? -1;
  const at = sceneAtStep(scene, through);
  // A non-folding base/through index can fail (a malformed step); degrade honestly to the
  // base outline rather than crash — the floor must always produce something.
  const folded = at.ok ? at.value : { version: scene.version, root: scene.root };
  const lines = [nodeOutline(folded.root, 0, opts?.extensionOutline)];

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
function nodeOutline(
  node: SceneNode,
  depth: number,
  extensionOutline?: (node: SceneNode) => string | undefined,
): string {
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
      const kids = node.children.map((c) => nodeOutline(c, depth + 1, extensionOutline));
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
    case "diagram": {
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
    case "tree": {
      const walk = (item: TreeNodeItem, depth: number): string[] => {
        const tag =
          item.state === "highlight" ? " [highlighted]" : item.state === "dim" ? " [dim]" : "";
        const head = `${"  ".repeat(depth)}${item.label}${tag}`;
        const kids = (item.children ?? []).flatMap((c) => walk(c, depth + 1));
        return [head, ...kids];
      };
      return walk(node.root, depth).join("\n");
    }
    case "state-diagram": {
      const labelOf = new Map(node.states.map((s) => [s.id, s] as const));
      const mark = (id: string): string => {
        const v = labelOf.get(id);
        if (!v) return id;
        const tag = v.state === "highlight" ? " [active]" : v.state === "dim" ? " [dim]" : "";
        return `${v.label}${tag}`;
      };
      const lines: string[] = [];
      if (node.initial) lines.push(`${pad}● -> ${mark(node.initial)}`);
      for (const t of node.transitions) {
        const via = t.label ? ` : ${t.label}` : "";
        const tag = t.state === "highlight" ? " [highlighted]" : t.state === "dim" ? " [dim]" : "";
        lines.push(`${pad}${mark(t.from)} -> ${mark(t.to)}${via}${tag}`);
      }
      return lines.length > 0
        ? lines.join("\n")
        : node.states.map((s) => pad + mark(s.id)).join("\n");
    }
    case "causal-loop": {
      const labelOf = new Map(node.nodes.map((n) => [n.id, n] as const));
      const mark = (id: string): string => labelOf.get(id)?.label ?? id;
      const sign = (p: CausalEdge["polarity"]): string => (p === "positive" ? "+" : "−");
      const lines = node.edges.map((e) => {
        const loop = e.loop ? ` {${e.loop}}` : "";
        return `${pad}${mark(e.from)} --${sign(e.polarity)}--> ${mark(e.to)}${loop}`;
      });
      for (const l of node.loops ?? []) {
        const badge = l.kind === "reinforcing" ? "R" : "B";
        lines.push(`${pad}loop ${l.id} [${badge}]${l.label ? `: ${l.label}` : ""}`);
      }
      return lines.length > 0
        ? lines.join("\n")
        : node.nodes.map((n) => pad + mark(n.id)).join("\n");
    }
    case "flow": {
      const labelOf = new Map(node.nodes.map((n) => [n.id, n] as const));
      const mark = (id: string): string => labelOf.get(id)?.label ?? id;
      const rows = node.links.map((l) => {
        const via = l.label ? ` (${l.label})` : "";
        return `${pad}${mark(l.from)} =[${l.value}]=> ${mark(l.to)}${via}`;
      });
      return rows.length > 0 ? rows.join("\n") : node.nodes.map((n) => pad + mark(n.id)).join("\n");
    }
    case "sequence-diagram": {
      const labelOf = new Map(node.participants.map((p) => [p.id, p.label] as const));
      const mark = (id: string): string => labelOf.get(id) ?? id;
      const arrow = (k: SequenceMessage["kind"]): string =>
        k === "return" ? "-->>" : k === "async" ? "->>" : "->";
      return node.messages
        .map((m) => `${pad}${mark(m.from)} ${arrow(m.kind)} ${mark(m.to)}: ${m.label}`)
        .join("\n");
    }
    case "timeline": {
      const laneOf = new Map(node.lanes.map((l) => [l.id, l.label] as const));
      const sorted = [...node.events].sort((a, b) => a.at - b.at);
      return sorted
        .map((e) => {
          const span = e.end !== undefined ? `${e.at}–${e.end}` : `${e.at}`;
          const lane = laneOf.get(e.lane) ?? e.lane;
          return `${pad}[${lane}] ${span}: ${e.label}`;
        })
        .join("\n");
    }
    case "heatmap": {
      const cur = node.cursor;
      const lines = node.values.map((row, r) => {
        const label = node.rowLabels?.[r] ?? `row ${r}`;
        const cells = row.map((v, c) =>
          cur && cur.row === r && cur.col === c ? `[${v}]` : `${v}`,
        );
        return `${pad}${label}: ${cells.join(" ")}`;
      });
      if (node.colLabels) lines.unshift(`${pad}columns: ${node.colLabels.join(" ")}`);
      return lines.join("\n");
    }
    case "comparison-table": {
      const headers = ["", ...node.subjects];
      const body = node.criteria.map((crit, i) => [
        crit,
        ...(node.cells[i] ?? []).map((c) => c.text),
      ]);
      const widths = headers.map((h, col) =>
        Math.max(h.length, ...body.map((r) => (r[col] ?? "").length)),
      );
      const fmt = (cells: string[]): string =>
        pad +
        cells
          .map((c, i) => c.padEnd(widths[i] ?? 0))
          .join("  ")
          .trimEnd();
      return [fmt(headers), ...body.map(fmt)].join("\n");
    }
    default: {
      // An out-of-catalog node type — an INSTALLED extension's node (the daemon validated the type
      // against the installed allowlist; the renderer trusts that). Ask the renderer-supplied resolver
      // for the extension's own outline first, so a degraded extension node lands on its real text
      // (`venn: a ∩ b`), not a bare `[type]`. Absent/undefined falls to the mechanical `[type]` floor —
      // degradation still lands, never a blank.
      const ext = extensionOutline?.(node);
      if (ext !== undefined) return pad + ext;
      // Exhaustiveness guard: the FROZEN catalog is explicitly appended-to, so a future built-in
      // SceneNode type added to the union WITHOUT a case here is a COMPILE error — not a silent `return
      // undefined` (a blank line at the markdown rung, eroding "degradation always lands somewhere
      // useful, never a blank"). At the type level the union is exhausted here, so `node` is `never`;
      // the only way to reach this at RUNTIME is an out-of-catalog extension node cast in (handled
      // above), whose `[type]` keeps the floor non-empty.
      const _exhaustive: never = node;
      return `${pad}[${(_exhaustive as { type: string }).type}]`;
    }
  }
}

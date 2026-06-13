import {
  BoxRenderable,
  bold,
  dim as dimChunk,
  fg,
  italic,
  type KeyEvent,
  type Renderable,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import {
  applyScenePatch,
  type BoxNode,
  type ChartNode,
  type CodeNode,
  type CodeRegion,
  type GraphNode,
  type Item,
  type Scene,
  type SceneNode,
  type ScenePatch,
  sceneAtStep,
  sceneTextOutline,
  type TableNode,
  type TextNode,
  type TextSpan,
  type ThemeRole,
} from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { flashcardPrefab } from "./prefabs/flashcard";
import { quizPrefab } from "./prefabs/quiz";
import { theme } from "./theme";

// The Scene interpreter (roadmap 01; plans/09): the renderer-side adapter behind the Canvas
// for the v1 node catalog. It renders the node tree, applies JSON-Patch updates incrementally
// (never a full re-send), walks renderer-local steps with next/prev, and degrades mechanically
// to the static text outline when a node fails to render (the T2 rung of the degradation
// ladder, doc 6 §2 — always lands somewhere useful, never a crash).
//
// On @opentui/core 0.4.1: the package ships a `CodeRenderable` backed by an *async*
// tree-sitter client whose highlight pass is a Promise (`highlightingDone`) and which loads
// grammar WASM at runtime. That is two problems for us: it is nondeterministic (golden frames
// would flap on async highlight timing), and it expresses *syntax* highlighting — token
// colors — not our region model (highlight/dim a learner's attention by line/span, plus
// gutter notes), which is the whole point of the code-walkthrough node. So we render plain
// styled text with our own region handling over `TextRenderable`, matching the markdown
// Prefab's deterministic approach. The same determinism argument drives table/graph/chart:
// they are hand-aligned plain text (the interpreter owns all geometry), so a frame is a
// function of the data alone — no async layout pass to flap on. (Noted as a deviation;
// tree-sitter coloring / a native table can layer under these later without changing the seam.)

// Highlight wins over dim on the same cell (attention beats de-emphasis). A line with neither
// renders in the base text color. Out-of-bounds regions (a line past the source, a column past
// the line) are dropped, never a crash: the agent must not be able to crash a render, and the
// doc's degradation mandate says land somewhere useful. (Decision noted; tested both ways.)
type Span = { startCol: number; endCol: number; style: "highlight" | "dim" };

// Gate wiring (v0.2): when a SceneRenderable is mounted against a live Canvas, step advances
// round-trip through Dispatch (the daemon is authoritative over step position — a gate is
// enforced server-side, ADR-0005 extended to Scenes). `handle` names this Scene's mount; the
// client is the renderer's Dispatch seam. `activity` is the open Activity an attempt behind a
// gate is logged under. Absent → the SceneRenderable is renderer-local (deterministic fold
// replay, no daemon): next/prev fold instantly and walk gates freely, because no live state and
// no learner memory exist to gate against. The gate is a protocol rule, so it lives where the
// protocol is — never in the renderer-local path.
export type SceneGate = { client: DispatchClient; handle: string; activity: string };

export class SceneRenderable extends BoxRenderable {
  private scene: Scene;
  // The step the Scene is currently folded to (-1 = before any step, the base state; plans/09's
  // base-state convention). With a gate wired, the daemon owns this number — advanceTo asks
  // Dispatch and only updates it on an `ok` (a refused gate leaves it put). Without one it is
  // renderer-local: next/prev mutate and re-fold instantly.
  private currentStep = -1;
  // The step folded just before the current one — the `from` of a step_advanced event.
  private priorStep = -1;
  // Latches the async Dispatch round-trip so a key-repeat never fires two overlapping advances.
  private busy = false;
  private body: Renderable | undefined;
  private readonly gate: SceneGate | undefined;
  // The live gate-affordance mount (the linked Item's quiz/flashcard) shown when a forward
  // advance is Refused, so an attempt unlocks the gate. Cleared once the gate is crossed.
  private gateAffordance: Renderable | undefined;

  constructor(ctx: RenderContext, scene: Scene, gate?: SceneGate, restoreStep?: number) {
    super(ctx, {
      id: "scene",
      border: true,
      borderColor: theme.border,
      title: titleFor(scene.root),
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
    });
    this.scene = scene;
    this.gate = gate;
    // Warm-resume restore (ADR-0013; v0.2 gate steps): re-fold to the saved mid-walkthrough step
    // directly, never through advanceTo's gate check — restoring a position the learner already
    // reached is not advancing into a gate. An out-of-range restore is ignored (stays at base).
    const steps = scene.steps ?? [];
    if (restoreStep !== undefined && restoreStep >= 0 && restoreStep < steps.length) {
      this.currentStep = restoreStep;
    }
    this.redraw();
    this.onKeyDown = (k) => this.handleKey(k);
  }

  // Apply a JSON-Patch incrementally: re-derive only the post-patch tree (the daemon already
  // validated it) and re-render. A patch that produces an invalid Scene returns the error so
  // the caller can degrade; the live tree is left untouched. The renderer never re-sends a
  // whole Scene — it always patches (plans/09).
  applyPatch(patch: ScenePatch): { ok: true } | { ok: false; error: string } {
    const applied = applyScenePatch(this.scene, patch);
    if (!applied.ok) return applied;
    this.scene = applied.value;
    this.redraw();
    return { ok: true };
  }

  get current(): Scene {
    return this.scene;
  }

  get step(): number {
    return this.currentStep;
  }

  get isGated(): boolean {
    return this.gate !== undefined;
  }

  // Fold to `index` WITHOUT any Dispatch round-trip — a passive sync, not a learner action. The live
  // driver calls this for a delivered `step` CanvasOp: the daemon already authorized that position
  // (the op is the wake-economy echo of an advanceStep it committed), so re-routing it through the
  // gate would double-apply and could re-gate a crossing the daemon already permitted. The local
  // fold honors bounds and re-renders; an out-of-range index is a no-op (never a crash).
  foldTo(index: number): void {
    const steps = this.scene.steps ?? [];
    if (index < -1 || index >= steps.length || index === this.currentStep) return;
    this.applyStep(index);
  }

  // Fold the Scene to step `index`. The single seam (step 2): with a gate wired this round-trips
  // through Dispatch (the daemon is authoritative; a forward move crossing an unattempted gate is
  // Refused and the gate affordance is mounted instead). Without one it is renderer-local —
  // instant fold, gates walked freely (deterministic replay, no daemon). Backward and same-index
  // moves are always permitted (a gate guards only forward travel). An out-of-range index is a
  // no-op. Returns a promise so callers (and tests) can await the round-trip; next()/prev() fire
  // it and let it settle (the busy latch prevents overlap).
  async advanceTo(index: number): Promise<void> {
    const steps = this.scene.steps ?? [];
    if (index < -1 || index >= steps.length) return;
    if (index === this.currentStep) return;
    const backward = index < this.currentStep;
    if (!this.gate || backward) {
      // Renderer-local (no daemon) or a backward move: fold immediately. A gated backward move
      // still syncs the daemon's authoritative step state, but never blocks on it.
      const gated = this.gate;
      this.applyStep(index);
      if (gated && backward) void this.syncBackward(index);
      return;
    }
    if (this.busy) return;
    this.busy = true;
    try {
      const res = (
        await this.gate.client.call({
          method: "advanceStep",
          params: { handle: this.gate.handle, to: index },
        })
      ).result;
      if (res.outcome === "ok") {
        this.clearGateAffordance();
        this.applyStep(index);
        // The renderer event is the wake-economy echo; the authoritative move already happened
        // above through advanceStep. Emitted only on success so a Refused gate never reports a
        // crossing that did not occur.
        void this.emitStepAdvanced(this.priorStep, index);
      } else if (res.outcome === "refusal") {
        // A gate said no: mount the linked Item's attempt affordance so an attempt unlocks it.
        // The step stays put (the daemon did not move it). The crossed gate is the first one
        // strictly ahead of the current step — its Item is what the Refusal names.
        await this.mountGateAffordance();
      }
      // An internal error leaves the step put and surfaces nothing visual here (the affordance
      // path is for Refusals, the pedagogy "no"); a real failure is not dressed as a gate.
    } finally {
      this.busy = false;
    }
  }

  next(): void {
    void this.advanceTo(this.currentStep + 1);
  }

  prev(): void {
    void this.advanceTo(this.currentStep - 1);
  }

  // Commit a fold locally and re-render. `priorStep` is kept so the step_advanced event can name
  // the transition the daemon just authorized.
  private applyStep(index: number): void {
    this.priorStep = this.currentStep;
    this.currentStep = index;
    // A committed fold supersedes any open gate affordance (the gate was crossed, or we rewound
    // away from it) — drop it so it never lingers under the new state.
    this.clearGateAffordance();
    this.redraw();
  }

  // A backward move is always permitted; still tell the daemon so its authoritative step state
  // (and any warm-resume snapshot) tracks the visible position. Fire-and-forget — backward never
  // blocks the renderer, and advanceStep permits it unconditionally.
  private async syncBackward(index: number): Promise<void> {
    if (!this.gate) return;
    await this.gate.client.call({
      method: "advanceStep",
      params: { handle: this.gate.handle, to: index },
    });
  }

  private async emitStepAdvanced(from: number, to: number): Promise<void> {
    if (!this.gate) return;
    await this.gate.client.call({
      method: "emitEvent",
      params: { event: { kind: "step_advanced", atMs: 0, handle: this.gate.handle, from, to } },
    });
  }

  // Mount the gate affordance: the linked Item's attempt widget (quiz for an MCQ/cloze Item,
  // flashcard for a self-asserted one), wired to submit with context 'gate'. Reuses the prefab
  // mount path (no duplicated attempt logic); on a successful attempt the learner re-presses
  // next and the gate clears. The Item is fetched through Dispatch (itemState) — the daemon owns
  // the Item; a proposed-Item gate works because itemState returns proposals too.
  private async mountGateAffordance(): Promise<void> {
    if (!this.gate) return;
    const step = (this.scene.steps ?? [])[this.gateAheadIndex()];
    const item = step?.gate?.item;
    if (!item) return;
    const res = (await this.gate.client.call({ method: "itemState", params: { item } })).result;
    if (res.outcome !== "ok" || !res.value) return;
    const parsed = res.value as Item;
    this.clearGateAffordance();
    this.gateAffordance = buildGateAffordance(this.ctx, parsed, this.gate);
    if (this.gateAffordance) {
      this.add(this.gateAffordance);
      this.gateAffordance.focus();
    }
  }

  // The first gate a forward advance crosses — the one the Refusal names. A gate at index g
  // guards advancing PAST step g (from g to g+1), so the scan starts at the current step itself
  // (matching the Canvas's crossing check: gate g is crossed when current <= g < target).
  private gateAheadIndex(): number {
    const steps = this.scene.steps ?? [];
    for (let g = this.currentStep; g < steps.length; g++) {
      if (steps[g]?.gate) return g;
    }
    return -1;
  }

  private clearGateAffordance(): void {
    if (!this.gateAffordance) return;
    this.remove(this.gateAffordance.id);
    this.gateAffordance.destroyRecursively();
    this.gateAffordance = undefined;
  }

  private handleKey(k: KeyEvent): void {
    // Step navigation keys follow the quiz Prefab's single-letter convention (n/p), with the
    // arrow synonyms the learner reaches for. When the gate affordance has focus its own keys win
    // (it is a child renderable); n/p here drive the walkthrough itself.
    if (k.name === "n" || k.name === "right") this.next();
    else if (k.name === "p" || k.name === "left") this.prev();
  }

  private redraw(): void {
    // Render the node tree at the current fold. A bad step fold degrades to the base state
    // rather than crash (sceneAtStep already returns an error, never a partial). redraw runs
    // post-mount (applyPatch/advanceTo call it), so a node that throws *during* its render — a
    // renderer bug, not a bad patch — must not crash the live session: it degrades in place to
    // the mechanical outline (the same floor mountScene gives a fresh Scene). Patches are
    // schema-validated so this is belt-and-braces, but the degradation mandate is absolute.
    const at = sceneAtStep(this.scene, this.currentStep);
    const root = at.ok ? at.value.root : this.scene.root;
    if (this.body) {
      this.remove(this.body.id);
      this.body.destroyRecursively();
    }
    try {
      this.body = renderRootBody(this.ctx, root);
      this.title = titleFor(root);
    } catch {
      this.body = outlineBody(this.ctx, { ...this.scene, root }, this.currentStep);
      this.title = `${titleFor(root)} (text outline)`;
    }
    this.add(this.body);
  }
}

// ── per-node renderers ───────────────────────────────────────────────────────────────────
// Each returns a Renderable for one node; box recurses. The interpreter owns all geometry —
// every drawing node is laid out here from the data alone, deterministically.

function renderNode(ctx: RenderContext, node: SceneNode): Renderable {
  switch (node.type) {
    case "code":
      return renderCode(ctx, node);
    case "text":
      return renderText(ctx, node);
    case "box":
      return renderBox(ctx, node);
    case "graph":
      return renderGraph(ctx, node);
    case "table":
      return renderTable(ctx, node);
    case "chart":
      return renderChart(ctx, node);
  }
}

function titleFor(node: SceneNode): string {
  return node.type === "box" ? (node.title ?? "box") : node.type;
}

// The Scene's root body. The SceneRenderable chrome already draws the border + title for the root,
// so rendering a box root through renderBox again would double the frame and heading — the box-in-a-
// box with the same title the learner saw. A box root is therefore rendered as its bare children laid
// out in the root's own direction/gap (the chrome IS the box); any non-box root renders normally.
function renderRootBody(ctx: RenderContext, root: SceneNode): Renderable {
  if (root.type !== "box") return renderNode(ctx, root);
  const body = new BoxRenderable(ctx, {
    id: `box-${root.id}`,
    flexDirection: root.direction === "row" ? "row" : "column",
    gap: root.gap ?? 0,
    width: "100%",
  });
  for (const child of root.children) body.add(renderNode(ctx, child));
  return body;
}

function renderBox(ctx: RenderContext, node: BoxNode): BoxRenderable {
  const box = new BoxRenderable(ctx, {
    id: `box-${node.id}`,
    flexDirection: node.direction === "row" ? "row" : "column",
    gap: node.gap ?? 0,
    border: node.border ?? false,
    borderColor: theme.border,
    title: node.title,
    titleColor: theme.title,
    width: "100%",
  });
  for (const child of node.children) box.add(renderNode(ctx, child));
  return box;
}

const ROLE_FG: Record<ThemeRole, (s: string) => TextChunk> = {
  text: fg(theme.text),
  muted: fg(theme.muted),
  accent: fg(theme.accent),
  correct: fg(theme.correct),
  wrong: fg(theme.wrong),
  border: fg(theme.border),
  title: fg(theme.title),
};

// A span's chunk: the theme role picks the color (never a raw color), emphasis picks the
// weight (strong=bold, code=accent-on-muted-ish via italic marker, dim=de-emphasized). Role
// and emphasis compose; absent role falls back to the base text color.
function spanChunk(span: TextSpan): TextChunk {
  const color = span.role ? ROLE_FG[span.role] : fg(theme.text);
  const styled = color(span.text);
  if (span.emphasis === "strong") return bold(styled);
  if (span.emphasis === "code") return italic(span.role ? styled : fg(theme.accent)(span.text));
  if (span.emphasis === "dim") return dimChunk(styled);
  return styled;
}

function renderText(ctx: RenderContext, node: TextNode): TextRenderable {
  const chunks = node.spans.map(spanChunk);
  return new TextRenderable(ctx, {
    wrapMode: "word",
    content: { chunks: chunks.length > 0 ? chunks : [plain("")] } as StyledText,
  });
}

function renderCode(ctx: RenderContext, node: CodeNode): BoxRenderable {
  const box = new BoxRenderable(ctx, { flexDirection: "row", width: "100%" });
  const gutterCol = new TextRenderable(ctx, { flexShrink: 0 });
  const sourceCol = new TextRenderable(ctx, { wrapMode: "none", flexGrow: 1 });
  const lines = node.source.split("\n");
  const gutter = new Map((node.gutter ?? []).map((a) => [a.line, a.text]));
  const gutterChunks: TextChunk[] = [];
  const sourceChunks: TextChunk[] = [];
  lines.forEach((text, i) => {
    const lineNo = i + 1;
    const note = gutter.get(lineNo);
    gutterChunks.push(dimChunk(note ? `▸ ` : `  `));
    gutterChunks.push(fg(theme.muted)(`${String(lineNo).padStart(3)} `));
    gutterChunks.push(fg(theme.accent)(note ? note : ""));
    gutterChunks.push(plain("\n"));
    for (const seg of styleLine(text, spansFor(node, lineNo, text.length))) {
      sourceChunks.push(chunkFor(seg.text, seg.style));
    }
    sourceChunks.push(plain("\n"));
  });
  gutterCol.content = { chunks: gutterChunks } as StyledText;
  sourceCol.content = { chunks: sourceChunks } as StyledText;
  box.add(gutterCol);
  box.add(sourceCol);
  return box;
}

// graph: interpreter-owned auto-layout. tree mode = an indented box-drawing tree rooted at the
// nodes with no incoming edge; dag mode = layered rows (topological depth) with box-drawing
// connectors. Layout stays simple and deterministic — cells are cheap, so a readable plain
// rendering beats a clever one that flaps. Highlight = bold accent, dim = de-emphasized.
function renderGraph(ctx: RenderContext, node: GraphNode): TextRenderable {
  const chunks = node.layout === "tree" ? graphTreeChunks(node) : graphDagChunks(node);
  return new TextRenderable(ctx, {
    wrapMode: "none",
    content: { chunks: chunks.length > 0 ? chunks : [plain("(empty graph)\n")] } as StyledText,
  });
}

function vertexChunk(node: GraphNode, id: string): TextChunk {
  const v = node.nodes.find((n) => n.id === id);
  const label = v ? v.label : id;
  if (v?.state === "highlight") return bold(fg(theme.accent)(label));
  if (v?.state === "dim") return dimChunk(label);
  return fg(theme.text)(label);
}

function graphTreeChunks(node: GraphNode): TextChunk[] {
  const childrenOf = new Map<string, string[]>();
  const hasParent = new Set<string>();
  for (const e of node.edges) {
    const kids = childrenOf.get(e.from) ?? [];
    kids.push(e.to);
    childrenOf.set(e.from, kids);
    hasParent.add(e.to);
  }
  const roots = node.nodes.filter((n) => !hasParent.has(n.id)).map((n) => n.id);
  const out: TextChunk[] = [];
  const seen = new Set<string>();
  const walk = (id: string, prefix: string, last: boolean, top: boolean): void => {
    const branch = top ? "" : last ? "└─ " : "├─ ";
    out.push(plain(prefix + branch), vertexChunk(node, id), plain("\n"));
    if (seen.has(id)) return; // a cycle stops here, never loops forever
    seen.add(id);
    const kids = childrenOf.get(id) ?? [];
    const childPrefix = top ? "" : prefix + (last ? "   " : "│  ");
    kids.forEach((k, i) => {
      walk(k, childPrefix, i === kids.length - 1, false);
    });
  };
  const starts = roots.length > 0 ? roots : node.nodes.map((n) => n.id);
  starts.forEach((r, i) => {
    walk(r, "", i === starts.length - 1, true);
  });
  return out;
}

function graphDagChunks(node: GraphNode): TextChunk[] {
  // Layer each node by its longest path from a source (deterministic topological depth). Edges
  // are listed under their source row with a box-drawing connector — a layered, readable plain
  // rendering, not a true planar layout (the interpreter keeps it simple on purpose).
  const depth = new Map<string, number>();
  const compute = (id: string, guard: Set<string>): number => {
    if (depth.has(id)) return depth.get(id) as number;
    if (guard.has(id)) return 0; // cycle guard
    guard.add(id);
    const incoming = node.edges.filter((e) => e.to === id);
    const d =
      incoming.length === 0 ? 0 : 1 + Math.max(...incoming.map((e) => compute(e.from, guard)));
    depth.set(id, d);
    return d;
  };
  for (const n of node.nodes) compute(n.id, new Set());
  const byDepth = [...node.nodes].sort(
    (a, b) => (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0) || a.id.localeCompare(b.id),
  );
  const out: TextChunk[] = [];
  for (const v of byDepth) {
    out.push(plain("  ".repeat(depth.get(v.id) ?? 0)), vertexChunk(node, v.id), plain("\n"));
    for (const e of node.edges.filter((edge) => edge.from === v.id)) {
      const edgeTag = (s: string): TextChunk =>
        e.state === "highlight" ? bold(fg(theme.accent)(s)) : dimChunk(s);
      const label = e.label ? ` (${e.label})` : "";
      out.push(
        plain(`${"  ".repeat((depth.get(v.id) ?? 0) + 1)}└→ `),
        vertexChunk(node, e.to),
        edgeTag(label),
        plain("\n"),
      );
    }
  }
  return out;
}

const CELL_EMPHASIS: Record<NonNullable<TextSpan["emphasis"]>, (s: string) => TextChunk> = {
  strong: (s) => bold(fg(theme.text)(s)),
  dim: (s) => dimChunk(s),
  code: (s) => fg(theme.accent)(s),
};

// table: aligned columns. Widths come from the data (header + every cell), so a frame is a
// function of the rows alone — deterministic. Hand-aligned over TextRenderable for the same
// determinism reason the code node hand-rolls its layout (TextTableRenderable carries an
// async measure pass we do not want in golden frames).
function renderTable(ctx: RenderContext, node: TableNode): TextRenderable {
  const headers = node.columns.map((c) => c.header);
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...node.rows.map((r) => (r[i]?.text ?? "").length)),
  );
  const chunks: TextChunk[] = [];
  headers.forEach((h, i) => {
    chunks.push(bold(fg(theme.title)(h.padEnd(widths[i] ?? 0))));
    if (i < headers.length - 1) chunks.push(plain("  "));
  });
  chunks.push(plain("\n"));
  chunks.push(fg(theme.border)(widths.map((w) => "─".repeat(w)).join("──")), plain("\n"));
  for (const row of node.rows) {
    node.columns.forEach((_, i) => {
      const cell = row[i];
      const text = (cell?.text ?? "").padEnd(widths[i] ?? 0);
      chunks.push(cell?.emphasis ? CELL_EMPHASIS[cell.emphasis](text) : fg(theme.text)(text));
      if (i < node.columns.length - 1) chunks.push(plain("  "));
    });
    chunks.push(plain("\n"));
  }
  return new TextRenderable(ctx, { wrapMode: "none", content: { chunks } as StyledText });
}

// chart: braille-dot line / block bar rendering, hand-rolled (2x4 dots per cell). The
// interpreter decides everything from the series; a frame is a function of the data. A flat or
// empty series renders an honest baseline rather than crashing.
const CHART_HEIGHT = 4; // cells tall → 16 braille dot-rows
const CHART_WIDTH = 32; // cells wide

function renderChart(ctx: RenderContext, node: ChartNode): TextRenderable {
  const chunks = node.kind === "bar" ? chartBarChunks(node) : chartLineChunks(node);
  const head = [
    fg(theme.muted)(`${node.kind} chart`),
    plain("\n"),
    ...node.series.flatMap((s, i) => seriesSummary(s, i)),
  ];
  return new TextRenderable(ctx, {
    wrapMode: "none",
    content: { chunks: [...head, ...chunks] } as StyledText,
  });
}

function seriesSummary(s: ChartNode["series"][number], i: number): TextChunk[] {
  const name = s.name ?? `series ${i + 1}`;
  if (s.points.length === 0) return [fg(theme.muted)(`${name}: (no data)`), plain("\n")];
  const min = Math.min(...s.points);
  const max = Math.max(...s.points);
  const last = s.points[s.points.length - 1];
  return [fg(theme.muted)(`${name}: min ${min} max ${max} last ${last}`), plain("\n")];
}

// Braille dot bit per (col, row-in-cell): the Unicode braille pattern packs 2 columns × 4 rows;
// the bit order is the standard dot numbering (1,2,3 / 4,5,6 left col top-down, 7,8 bottom).
const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

function chartLineChunks(node: ChartNode): TextChunk[] {
  const points = node.series[0]?.points ?? [];
  if (points.length === 0) return [];
  const dotW = CHART_WIDTH * 2;
  const dotH = CHART_HEIGHT * 4;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  // Grid of braille cells: each accumulates dot bits, rendered as one braille glyph.
  const grid: number[][] = Array.from({ length: CHART_HEIGHT }, () =>
    Array.from({ length: CHART_WIDTH }, () => 0),
  );
  points.forEach((p, i) => {
    const x = points.length === 1 ? 0 : Math.round((i / (points.length - 1)) * (dotW - 1));
    const y = dotH - 1 - Math.round(((p - min) / span) * (dotH - 1));
    const cellX = Math.floor(x / 2);
    const cellY = Math.floor(y / 4);
    const bit = BRAILLE_BITS[y % 4]?.[x % 2] ?? 0;
    const row = grid[cellY];
    if (row && cellX < row.length) row[cellX] = (row[cellX] ?? 0) | bit;
  });
  const out: TextChunk[] = [];
  for (const row of grid) {
    out.push(
      fg(theme.accent)(row.map((b) => String.fromCharCode(0x2800 + b)).join("")),
      plain("\n"),
    );
  }
  return out;
}

function chartBarChunks(node: ChartNode): TextChunk[] {
  const points = node.series[0]?.points ?? [];
  if (points.length === 0) return [];
  const max = Math.max(...points, 0);
  const span = max || 1;
  const out: TextChunk[] = [];
  points.forEach((p, i) => {
    const filled = Math.round((Math.max(p, 0) / span) * CHART_WIDTH);
    const label = node.xLabels?.[i] ?? String(i);
    out.push(
      fg(theme.muted)(`${label.padStart(3)} `),
      fg(theme.accent)("█".repeat(filled)),
      fg(theme.muted)(` ${p}`),
      plain("\n"),
    );
  });
  return out;
}

// The styled segments for one code node, per source line — the pure region model behind the
// render. Exported so the highlight/dim/overlap/out-of-bounds rules are assertable without
// relying on color (captureCharFrame records glyphs, not styles): the *segmentation* is what
// proves a region was applied, since highlight/dim only change color. `style` is undefined for
// a plain segment, "highlight" or "dim" otherwise.
export type StyledSegment = { text: string; style: "highlight" | "dim" | undefined };

export function codeSegments(node: CodeNode): StyledSegment[][] {
  return node.source
    .split("\n")
    .map((text, i) => styleLine(text, spansFor(node, i + 1, text.length)));
}

// The spans active on one line, from the node's highlight/dim regions. A region with no
// column span covers the whole line. Out-of-bounds columns are clamped to the line; an
// out-of-bounds line contributes nothing (filtered by the caller via the line match).
function spansFor(node: CodeNode, lineNo: number, lineLen: number): Span[] {
  const spans: Span[] = [];
  const add = (regions: CodeRegion[] | undefined, style: Span["style"]) => {
    for (const r of regions ?? []) {
      if (r.line !== lineNo) continue;
      const start = Math.max(0, Math.min(r.startCol ?? 0, lineLen));
      const end = Math.max(start, Math.min(r.endCol ?? lineLen, lineLen));
      spans.push({ startCol: start, endCol: end, style });
    }
  };
  add(node.dim, "dim");
  add(node.highlight, "highlight");
  return spans; // precedence (highlight beats dim) is resolved per-cell in styleLine
}

// Split one source line into styled segments by character index, highlight winning over dim.
function styleLine(text: string, spans: Span[]): StyledSegment[] {
  if (spans.length === 0) return text === "" ? [] : [{ text, style: undefined }];
  const styleAt = (i: number): Span["style"] | undefined => {
    let s: Span["style"] | undefined;
    for (const sp of spans) {
      if (i >= sp.startCol && i < sp.endCol) {
        if (sp.style === "highlight") return "highlight";
        s = "dim";
      }
    }
    return s;
  };
  const segments: StyledSegment[] = [];
  let run = "";
  let runStyle: Span["style"] | undefined;
  const flush = () => {
    if (run === "") return;
    segments.push({ text: run, style: runStyle });
    run = "";
  };
  for (let i = 0; i < text.length; i++) {
    const st = styleAt(i);
    if (st !== runStyle) {
      flush();
      runStyle = st;
    }
    run += text[i];
  }
  flush();
  return segments;
}

function chunkFor(text: string, style: "highlight" | "dim" | undefined): TextChunk {
  if (style === "highlight") return fg(theme.title)(text);
  if (style === "dim") return dimChunk(text);
  return plain(text);
}

function plain(s: string): TextChunk {
  return fg(theme.text)(s);
}

// Mechanical degradation (doc 6 §2): when a node cannot render, the interpreter falls back to
// the static text outline — every node type's mechanical rule, no styling, no model. This is
// the renderer's last rung before plain markdown; it always succeeds. With steps, the outline
// renders the fold at `throughStep` (base = before any step) and withholds content past an
// unattempted gate.
export function sceneFloor(
  ctx: RenderContext,
  scene: Scene,
  opts?: { throughStep?: number; gatePrompt?: (item: string) => string | undefined },
): BoxRenderable {
  const root = new BoxRenderable(ctx, {
    id: "scene-floor",
    border: true,
    borderColor: theme.border,
    title: `${titleFor(scene.root)} (text outline)`,
    titleColor: theme.muted,
    flexDirection: "column",
    width: "100%",
    paddingLeft: 1,
    paddingRight: 1,
  });
  root.add(outlineBody(ctx, scene, opts?.throughStep ?? -1, opts?.gatePrompt));
  return root;
}

// The bare outline text for a Scene at a given fold — shared by sceneFloor (a fresh degraded
// mount) and SceneRenderable.redraw's in-place degrade (a node that throws mid-session). A
// `gatePrompt` resolver (supplied by the daemon at the snapshot level, where the Item is in
// reach) renders the gate's Item prompt instead of its id; the schema stays pure (no DB here).
function outlineBody(
  ctx: RenderContext,
  scene: Scene,
  throughStep: number,
  gatePrompt?: (item: string) => string | undefined,
): TextRenderable {
  const chunks: TextChunk[] = [];
  for (const line of sceneTextOutline(scene, { throughStep, gatePrompt }).split("\n")) {
    chunks.push(fg(theme.text)(line), plain("\n"));
  }
  return new TextRenderable(ctx, { wrapMode: "none", content: { chunks } as StyledText });
}

// Mount a Scene, degrading to the text outline if the styled render throws for any reason (the
// Canvas's mechanical floor for T2). The renderer never crashes the session on a bad Scene — it
// lands on the outline. The SceneRenderable re-renders on patch and step changes inside its own
// methods; those callers (applyPatch returns the error; advanceTo no-ops out of range) cannot
// reach an unrenderable state because applyScenePatch/sceneAtStep validate before the render,
// but a node that throws *during* its render (a renderer bug, not a bad patch) still lands here
// because the constructor render runs under this try/catch.
export function mountScene(
  ctx: RenderContext,
  scene: Scene,
  gate?: SceneGate,
  restoreStep?: number,
): BoxRenderable {
  try {
    return new SceneRenderable(ctx, scene, gate, restoreStep);
  } catch {
    return sceneFloor(ctx, scene, { throughStep: restoreStep ?? -1 });
  }
}

// Build the gate-affordance widget for a linked Item: the same attempt Prefab review uses, wired
// to submit with context 'gate' (already in AttemptContext) and under the Scene's open Activity.
// Reuse, never duplicate — the quiz/flashcard prefabs own all attempt and self-grade logic; this
// only adapts the Item's stored body into their props. An MCQ Item mounts the quiz with its
// options/answer; a flashcard Item mounts the flashcard with its back; anything else (cloze,
// code_task, explain_back — not a v0.2 gate target) returns undefined, so the gate degrades to
// no affordance rather than mounting a wrong widget. The grade still rides Dispatch → Registrar;
// the widget decides no pedagogy.
export function buildGateAffordance(
  ctx: RenderContext,
  item: Item,
  gate: SceneGate,
): Renderable | undefined {
  if (item.body.format === "mcq") {
    return quizPrefab.mount({
      ctx,
      client: gate.client,
      props: {
        item: item.id,
        activity: gate.activity,
        prompt: item.prompt,
        context: "gate",
        hints: item.hints,
        mode: { format: "mcq", options: item.body.options, answerIndex: item.body.answerIndex },
      },
    });
  }
  if (item.body.format === "flashcard") {
    return flashcardPrefab.mount({
      ctx,
      client: gate.client,
      props: {
        item: item.id,
        activity: gate.activity,
        front: item.prompt,
        back: item.body.back,
        context: "gate",
        hints: item.hints,
      },
    });
  }
  return undefined;
}

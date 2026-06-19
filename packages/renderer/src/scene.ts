import {
  BoxRenderable,
  bg,
  bold,
  type CliRenderer,
  dim as dimChunk,
  fg,
  italic,
  type KeyEvent,
  type Renderable,
  type RenderContext,
  type RendererHandle,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import {
  applyScenePatch,
  type BoxNode,
  type CausalEdge,
  type CausalLoopNode,
  type ChartNode,
  type CodeNode,
  type CodeRegion,
  type ComparisonTableNode,
  type DiagramNode,
  type FlowNode,
  type GraphNode,
  type GraphVertex,
  type HeatmapNode,
  type Item,
  type Scene,
  type SceneNode,
  type ScenePatch,
  type SequenceDiagramNode,
  type SequenceMessage,
  type StateDiagramNode,
  sceneAtStep,
  sceneTextOutline,
  type TableNode,
  type TextNode,
  type TextSpan,
  type ThemeRole,
  type TimelineNode,
  type TreeNode,
  type TreeNodeItem,
} from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { RasterChartRenderable, rasterCapable } from "./graphics";
import { kittySpikeEnabled, tryKittyChart } from "./kitty-spike";
import { cueLine } from "./prefabs/cue";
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
  // The learner-facing navigation cue (G13/I3): a live (gated) walkthrough tells the learner how to
  // step forward AND back. Back-navigation already works (prev() folds backward without a re-gate —
  // a passed step's gate was already satisfied), but nothing SAID so, so the learner felt one-way.
  // Shown only on the live path (a gate is wired): the renderer-local body the transport/manipulable
  // wrap brings its own cue, so an un-gated SceneRenderable stays cue-free (no double footer).
  private navCue: TextRenderable | undefined;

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
    // The position the round-trip started from. A backward move (the fast-path above) bypasses the busy
    // latch, so the learner can press [←] while this forward advance is in flight (the new "[←] back"
    // cue actively invites it). If they do, currentStep moves and this forward result is STALE — applying
    // it would snap them forward again. Guard both branches on the start position so a late forward
    // result never clobbers a backward fold the learner made mid-flight.
    const from = this.currentStep;
    try {
      const res = (
        await this.gate.client.call({
          method: "advanceStep",
          params: { handle: this.gate.handle, to: index },
        })
      ).result;
      // A backward move landed during the round-trip — the learner left this position. Honor it: do not
      // snap forward, and do not mount a gate affordance for a crossing they no longer want.
      if (this.currentStep !== from) return;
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
      // Re-append the nav cue AFTER the gate affordance so it truly sits last (redraw added it right
      // after the body, before this later mount) — the cue belongs under the whole widget, never wedged
      // between the body and the locked quiz.
      this.reappendNavCue();
      this.gateAffordance.focus();
    }
  }

  // Move the nav cue to the end of the child list (re-add removes-then-appends in opentui). Called after
  // a later child (the gate affordance) mounts so the cue stays the last row.
  private reappendNavCue(): void {
    if (this.navCue) this.add(this.navCue);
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
    this.redrawNavCue();
  }

  // The navigation cue (G13/I3): on the live (gated) path only, a dim footer naming forward/back step
  // keys plus the standing "[tab] message tutor" affordance (cueLine, the one shared cue shape). "[←]
  // back" appears only when a back exists (currentStep > -1) — going back is always safe here (a passed
  // step's gate was already satisfied, so prev() never re-gates). Re-rendered each fold so the back
  // affordance tracks the position. redraw() adds it right after the body; when a gate affordance mounts
  // LATER (mountGateAffordance), reappendNavCue moves it back to the end so it truly sits under the
  // whole widget, never wedged between the body and the locked quiz.
  private redrawNavCue(): void {
    if (!this.gate) return;
    if (this.navCue) {
      this.remove(this.navCue.id);
      this.navCue.destroyRecursively();
    }
    const back = this.currentStep > -1 ? "   [←]/p back" : "";
    this.navCue = new TextRenderable(this.ctx, { content: cueLine(`[n]/→ next${back}`) });
    this.add(this.navCue);
  }
}

// ── per-node renderers ───────────────────────────────────────────────────────────────────
// Each returns a Renderable for one node; box recurses. The interpreter owns all geometry —
// every drawing node is laid out here from the data alone, deterministically.

// ── extension scene nodes (roadmap 06 "The installed rung") ──────────────────────────────
// An INSTALLED extension contributes a scene-node renderer for a `type` outside the frozen catalog.
// It rides the SAME degradation discipline as the built-ins: a render fn returns deterministic styled
// text (chunks, never a raw color — the role picks the color), and an outline fn is the floor rule the
// degradation ladder lands on. Both are required (an extension node with no outline would break
// "degradation always lands"). The registry is module-level — exactly like the prefab REGISTRY — and
// the live driver populates it at session start from the daemon's ENABLED extension set; an absent
// type falls through renderNode's default to the schema outline, so a disabled/missing extension
// degrades cleanly rather than crashing.

// One styled run an extension's render fn emits: the text plus an optional theme ROLE (never a raw
// color — the renderer maps the role to the active theme, honoring the "no raw color" invariant). This
// is the published contract a third party codes against (documented in docs/extensions.md); it is
// deliberately opentui-free so an extension author never imports renderer internals.
export type ExtensionRenderChunk = { text: string; role?: ThemeRole };
// The render + outline contract an extension scene-node registers. `render` returns deterministic
// styled runs (no async, no geometry — same discipline as the built-in nodes); `outline` returns the
// mechanical floor text. `node` is the validated SceneNode (its extra `type`), handed opaquely.
export type ExtensionSceneNodeRenderer = {
  render: (node: SceneNode) => ExtensionRenderChunk[];
  outline: (node: SceneNode) => string;
};

const EXTENSION_NODES = new Map<string, ExtensionSceneNodeRenderer>();

// Register the ENABLED installed extensions' scene-node renderers (called by the live driver at session
// start). Replaces the whole set so a re-register after an enable/disable never leaves a stale node.
export function registerExtensionSceneNodes(
  nodes: { type: string; render: unknown; outline: unknown }[],
): void {
  EXTENSION_NODES.clear();
  for (const n of nodes) {
    if (typeof n.render !== "function" || typeof n.outline !== "function") continue;
    EXTENSION_NODES.set(n.type, {
      render: n.render as ExtensionSceneNodeRenderer["render"],
      outline: n.outline as ExtensionSceneNodeRenderer["outline"],
    });
  }
}

// The schema's nodeOutline cannot reach an extension type (the frozen catalog has no case for it), so
// the renderer carries the extension outline rule. Passed to sceneTextOutline by outlineBody as its
// `extensionOutline` resolver, so a degraded extension node lands on its OWN registered outline (e.g.
// `venn: a ∩ b`) rather than the schema's bare `[type]` floor. Undefined for an unregistered type, so
// the floor falls back to `[type]` — degradation still always lands.
export function extensionNodeOutline(node: SceneNode): string | undefined {
  return EXTENSION_NODES.get((node as { type: string }).type)?.outline(node);
}

// Render one extension node's styled runs into the shared no-wrap TextRenderable. A run's role picks
// the color through the same ROLE_FG table the built-in spans use (never a raw color); an unknown role
// falls back to the base text color. An empty render degrades to the node's outline text, so the
// learner never sees a blank — the degradation mandate holds even inside a contributed node.
function renderExtensionNode(
  ctx: RenderContext,
  entry: ExtensionSceneNodeRenderer,
  node: SceneNode,
): TextRenderable {
  const chunks = entry.render(node).map((c) => (c.role ? ROLE_FG[c.role] : plain)(c.text));
  return chunksText(ctx, chunks, entry.outline(node));
}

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
    case "heatmap":
      return renderHeatmap(ctx, node);
    case "timeline":
      return renderTimeline(ctx, node);
    case "comparison-table":
      return renderComparisonTable(ctx, node);
    case "diagram":
      return renderDiagram(ctx, node);
    case "tree":
      return renderTree(ctx, node);
    case "state-diagram":
      return renderStateDiagram(ctx, node);
    case "causal-loop":
      return renderCausalLoop(ctx, node);
    case "flow":
      return renderFlow(ctx, node);
    case "sequence-diagram":
      return renderSequenceDiagram(ctx, node);
    default: {
      // An INSTALLED extension's scene-node type is outside the frozen catalog: consult the
      // extension registry before giving up. A registered renderer renders the node (degrading to its
      // own outline on an empty render); an UNregistered type (no extension contributes it, or it is
      // disabled) throws, so redraw's try/catch lands on the mechanical text outline (the T2 rung) —
      // every type still has SOME outline (the extension's, or the schema's `[type]` floor), so the
      // ladder always lands. The agent can never reach this branch with a capability: an extension
      // node type only renders here because a human installed the extension that contributes it.
      const ext = EXTENSION_NODES.get((node as { type: string }).type);
      if (ext) return renderExtensionNode(ctx, ext, node);
      throw new Error(`scene node "${(node as SceneNode).type}" has no renderer in this slice`);
    }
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

// Wrap a node renderer's chunks in the shared no-wrap TextRenderable, falling back to the empty-state
// label when nothing was produced — the one place the "(empty X)" convention for every diagram lives.
function chunksText(ctx: RenderContext, chunks: TextChunk[], emptyLabel: string): TextRenderable {
  return new TextRenderable(ctx, {
    wrapMode: "none",
    content: { chunks: chunks.length > 0 ? chunks : [plain(emptyLabel)] } as StyledText,
  });
}

// graph: interpreter-owned auto-layout. tree mode = an indented box-drawing tree rooted at the
// nodes with no incoming edge; dag mode = layered rows (topological depth) with box-drawing
// connectors. Layout stays simple and deterministic — cells are cheap, so a readable plain
// rendering beats a clever one that flaps. Highlight = bold accent, dim = de-emphasized.
function renderGraph(ctx: RenderContext, node: GraphNode): TextRenderable {
  const chunks = node.layout === "tree" ? graphTreeChunks(node) : graphDagChunks(node);
  return chunksText(ctx, chunks, "(empty graph)\n");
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
    out.push(plain(prefix + branch), rosterChunk(node.nodes, id), plain("\n"));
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
  const depth = rankByDepth(node.nodes, node.edges);
  const byDepth = [...node.nodes].sort(
    (a, b) => (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0) || a.id.localeCompare(b.id),
  );
  const out: TextChunk[] = [];
  for (const v of byDepth) {
    out.push(plain("  ".repeat(depth.get(v.id) ?? 0)), rosterChunk(node.nodes, v.id), plain("\n"));
    for (const e of node.edges.filter((edge) => edge.from === v.id)) {
      const edgeTag = (s: string): TextChunk =>
        e.state === "highlight" ? bold(fg(theme.accent)(s)) : dimChunk(s);
      const label = e.label ? ` (${e.label})` : "";
      out.push(
        plain(`${"  ".repeat((depth.get(v.id) ?? 0) + 1)}└→ `),
        rosterChunk(node.nodes, e.to),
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

// The renderer's native output handle, if `ctx` is the CliRenderer (it is on every live mount). Used
// only by the caged kitty spike to target opentui's real output stream; an honest `in` narrowing, not
// an `as unknown` cast, so a RenderContext that is not a CliRenderer yields undefined instead of a
// bogus handle.
function rendererHandleOf(ctx: RenderContext): RendererHandle | undefined {
  return "rendererPtr" in ctx ? (ctx as CliRenderer).rendererPtr : undefined;
}

function renderChart(ctx: RenderContext, node: ChartNode): Renderable {
  // Caged real-image spike (ADR-0028), off by default: only when TUITOR_KITTY_IMAGES=1 AND a
  // kitty/Ghostty terminal AND no multiplexer; otherwise it returns null and we fall through. Dead in
  // every test and the default app (the env flag is unset). The spike writes to opentui's native
  // output via the renderer's `rendererPtr`, which lives ONLY on the CliRenderer — never on the
  // RenderContext this function carries — so we read it off the renderer here and thread it in. The
  // live mount always passes the CliRenderer as ctx (Shell.mountScene → mountScene → renderChart); if
  // a context without that handle ever reaches here, the spike declines rather than write to nothing.
  if (kittySpikeEnabled(ctx.capabilities)) {
    const handle = rendererHandleOf(ctx);
    if (handle !== undefined) {
      const k = tryKittyChart(ctx, node, handle);
      if (k) return k;
    }
  }
  // Graphics-capable terminal → a real raster image via our own JS rasterizer (sextant 2×3 by default,
  // TUITOR_BLOCK_RES; roadmap Phase 4); every other terminal (and the headless test renderer, whose
  // capabilities default to null) → the braille chart below, byte-identical. The degradation ladder
  // already lands on braille; this only adds a richer top rung where the terminal can host it.
  if (rasterCapable(ctx.capabilities)) return new RasterChartRenderable(ctx, node);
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

// heatmap: a truecolor density grid. Each value maps to a background color on a fixed two-stop
// viridis-ish ramp (low=cool, high=warm) interpolated in RGB — a frame is a function of the data,
// no async color pass to flap. Two cells per value (`██`) so a cell reads as a square block, the
// numeric value dimmed alongside so the grid stays legible without color (the glyph carries the
// number; the color carries the magnitude — captureCharFrame records the glyphs, the palette is
// stable for any color-bearing assert). Row/col labels are optional; a ragged or empty grid never
// crashes — a missing cell is skipped, an all-equal grid renders the low color honestly.
const HEAT_LOW: [number, number, number] = [0x44, 0x2c, 0x66]; // deep violet (low)
const HEAT_HIGH: [number, number, number] = [0xf6, 0xd5, 0x4a]; // warm gold (high)

function hex2(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");
}

function heatColor(t: number): string {
  const mix = (lo: number, hi: number): string => hex2(lo + (hi - lo) * t);
  return `#${mix(HEAT_LOW[0], HEAT_HIGH[0])}${mix(HEAT_LOW[1], HEAT_HIGH[1])}${mix(HEAT_LOW[2], HEAT_HIGH[2])}`;
}

function renderHeatmap(ctx: RenderContext, node: HeatmapNode): TextRenderable {
  const flat = node.values.flat();
  const min = flat.length > 0 ? Math.min(...flat) : 0;
  const max = flat.length > 0 ? Math.max(...flat) : 0;
  const span = max - min || 1;
  const rowLabelW = Math.max(
    0,
    ...(node.values.map((_, r) => (node.rowLabels?.[r] ?? "").length) ?? [0]),
  );
  // The "you are here" dot (G12): a manipulable-param slider patches node.cursor to walk a marked cell
  // across the surface. An out-of-bounds cursor draws nothing (never a crash) — the agent may patch a
  // value the grid does not have. The cell carries the same density bg; the cursor adds a bold ring
  // (◀v▶) so the dot reads under captureCharFrame (glyphs, not color) AND for a color-blind learner.
  const cur = node.cursor;
  const chunks: TextChunk[] = [];
  if (node.colLabels && node.colLabels.length > 0) {
    chunks.push(plain(" ".repeat(rowLabelW ? rowLabelW + 1 : 0)));
    for (const c of node.colLabels) chunks.push(fg(theme.muted)(` ${c.slice(0, 4).padEnd(4)} `));
    chunks.push(plain("\n"));
  }
  node.values.forEach((row, r) => {
    if (rowLabelW > 0) {
      chunks.push(fg(theme.muted)(`${(node.rowLabels?.[r] ?? "").padEnd(rowLabelW)} `));
    }
    row.forEach((v, c) => {
      const t = (v - min) / span;
      const num = String(v).slice(0, 4);
      const here = cur && cur.row === r && cur.col === c;
      // Six cells per value so the two-sided cursor ring sits flush WITHOUT eating a value digit: "◀" +
      // 4-padded value + "▶" on the cursor cell, a plain space-padded value otherwise (both width 6, so
      // the grid columns stay aligned). The 4-char value keeps a digit a 3-wide cell would have dropped
      // (e.g. 12.5, -9.5) — the cell numbers are part of what a loss-surface heatmap teaches.
      const cell = here ? `◀${num.padStart(4)}▶` : ` ${num.padStart(4)} `;
      const styled = bg(heatColor(t))(fg(theme.text)(cell));
      chunks.push(here ? bold(styled) : styled);
    });
    chunks.push(plain("\n"));
  });
  return chunksText(ctx, chunks, "(empty heatmap)\n");
}

// timeline: lanes stacked top-to-bottom, time mapped left-to-right onto a fixed track width. An
// event is a marker at its `at`; an event with `end` is a span drawn as a run of bars between the
// two ordinates. The interpreter owns the scale: it normalizes every `at`/`end` across all events
// to [0, TRACK_W). A `playhead` (the scrubbable position, renderer-local and folded by steps/the
// animation transport later) is drawn as a column marker over every lane — here it defaults to the
// latest event so a static mount shows "now" at the end; advanceStep/the transport move it. Labels
// hang under each lane track. Deterministic: positions are a pure function of the ordinates.
const TRACK_W = 40;

function renderTimeline(ctx: RenderContext, node: TimelineNode): TextRenderable {
  const ats = node.events.flatMap((e) => (e.end !== undefined ? [e.at, e.end] : [e.at]));
  const min = ats.length > 0 ? Math.min(...ats) : 0;
  const max = ats.length > 0 ? Math.max(...ats) : 0;
  const span = max - min || 1;
  const col = (at: number): number =>
    Math.max(0, Math.min(TRACK_W - 1, Math.round(((at - min) / span) * (TRACK_W - 1))));
  const playheadCol = node.events.length > 0 ? col(max) : -1;
  const laneW = Math.max(4, ...node.lanes.map((l) => l.label.length));
  const chunks: TextChunk[] = [];
  for (const lane of node.lanes) {
    const cells = Array.from({ length: TRACK_W }, () => " ");
    const marks: { col: number; label: string }[] = [];
    for (const e of node.events.filter((ev) => ev.lane === lane.id)) {
      const start = col(e.at);
      if (e.end !== undefined) {
        for (let c = start; c <= col(e.end); c++) cells[c] = "─";
      }
      cells[start] = e.state === "highlight" ? "◆" : "●";
      marks.push({ col: start, label: e.label });
    }
    chunks.push(fg(theme.title)(`${lane.label.padEnd(laneW)} `));
    cells.forEach((ch, c) => {
      if (c === playheadCol && ch === " ") chunks.push(fg(theme.wrong)("┊"));
      else if (c === playheadCol) chunks.push(bold(fg(theme.wrong)(ch)));
      else chunks.push(ch === " " ? fg(theme.border)("·") : fg(theme.accent)(ch));
    });
    chunks.push(plain("\n"));
    // Event labels under the lane, left-aligned at their column. One label per column, each TRUNCATED
    // to the span before the next mark's column (leaving a one-space gutter) so a long label never
    // overruns into — and interleaves with — the next mark's label. Without the truncation, writing a
    // label's full text and only skipping already-filled cells let a long label's tail leak into the
    // gaps a later mark left, garbling both (the WW1 timeline showed `DualrAlliance:aGermany...`). The
    // outline floor carries the full ordered list when a label is clipped.
    const labelRow = Array.from({ length: TRACK_W + laneW + 1 }, () => " ");
    // Sort by column and keep the first mark at each column (dedup), so "one label per column" holds
    // and the next-mark gap is measured against the next DISTINCT column.
    const byCol = [...marks].sort((a, b) => a.col - b.col);
    const distinct = byCol.filter((m, i) => i === 0 || m.col !== byCol[i - 1]?.col);
    distinct.forEach((m, i) => {
      const at = laneW + 1 + m.col;
      // The span this label may occupy: up to the next distinct mark's column (minus a one-space
      // gutter), or the row end for the last label. Clamped to ≥0 so adjacent marks just drop the
      // label rather than writing backward.
      const nextAt =
        i + 1 < distinct.length ? laneW + 1 + (distinct[i + 1]?.col ?? 0) : labelRow.length + 1;
      const span = Math.max(0, Math.min(m.label.length, nextAt - 1 - at, labelRow.length - at));
      for (let j = 0; j < span; j++) labelRow[at + j] = m.label[j] ?? " ";
    });
    chunks.push(fg(theme.muted)(labelRow.join("").trimEnd()), plain("\n"));
  }
  return chunksText(ctx, chunks, "(empty timeline)\n");
}

// comparison-table: criteria down the left (row headers), subjects across the top (column headers),
// `cells` criteria-major (cells[i][j] = criterion i for subject j). Per-cell emphasis marks the
// winner/difference. Hand-aligned for the same determinism reason as the plain table node; widths
// come from the data so a frame is a function of the cells alone. A ragged/short row pads with
// blanks rather than crashing.
function renderComparisonTable(ctx: RenderContext, node: ComparisonTableNode): TextRenderable {
  const headers = ["", ...node.subjects];
  const body = node.criteria.map((crit, i) => [
    crit,
    ...node.subjects.map((_, j) => node.cells[i]?.[j]?.text ?? ""),
  ]);
  const widths = headers.map((h, col) =>
    Math.max(h.length, ...body.map((r) => (r[col] ?? "").length)),
  );
  const chunks: TextChunk[] = [];
  headers.forEach((h, i) => {
    chunks.push(bold(fg(theme.title)(h.padEnd(widths[i] ?? 0))));
    if (i < headers.length - 1) chunks.push(plain("  "));
  });
  chunks.push(plain("\n"));
  chunks.push(fg(theme.border)(widths.map((w) => "─".repeat(w)).join("──")), plain("\n"));
  node.criteria.forEach((crit, i) => {
    chunks.push(bold(fg(theme.text)(crit.padEnd(widths[0] ?? 0))), plain("  "));
    node.subjects.forEach((_, j) => {
      const cell = node.cells[i]?.[j];
      const text = (cell?.text ?? "").padEnd(widths[j + 1] ?? 0);
      chunks.push(cell?.emphasis ? CELL_EMPHASIS[cell.emphasis](text) : fg(theme.text)(text));
      if (j < node.subjects.length - 1) chunks.push(plain("  "));
    });
    chunks.push(plain("\n"));
  });
  return new TextRenderable(ctx, { wrapMode: "none", content: { chunks } as StyledText });
}

// ── diagram-family renderers (slice R2) ──────────────────────────────────────────────────────
// All hand-rolled plain text over TextRenderable for the same determinism reason as graph/table:
// the interpreter owns every cell, so a frame is a pure function of the data — no async layout to
// flap on golden frames. Box-drawing + arrows carry structure; color/highlight carry signal. Each
// node type already has a mechanical text-outline rule in nodeOutline, so a render that throws
// lands on the outline (the T2 rung) and the ladder always lands.

// A labeled vertex chunk styled by its NodeState — shared shape for every diagram that has a
// nodes:GraphVertex[] roster (diagram/causal-loop/flow). Highlight = bold accent, dim =
// de-emphasized, normal = base text. An id with no matching vertex renders as the bare id.
function rosterChunk(nodes: readonly GraphVertex[], id: string): TextChunk {
  const v = nodes.find((n) => n.id === id);
  const label = v ? v.label : id;
  if (v?.state === "highlight") return bold(fg(theme.accent)(label));
  if (v?.state === "dim") return dimChunk(label);
  return fg(theme.text)(label);
}

// An edge-label tag styled by the edge's own state (highlight beats the base muted).
function edgeLabelChunk(state: GraphVertex["state"], text: string): TextChunk {
  if (text === "") return plain("");
  return state === "highlight" ? bold(fg(theme.accent)(text)) : fg(theme.muted)(text);
}

// diagram: a free node-link diagram. `layered` ranks nodes by longest path from a source (a
// deterministic Sugiyama-ish depth, same engine as the graph dag) and indents by rank; `force`
// has no canonical 2D embedding in a char grid, so it degrades to a deterministic adjacency
// listing (each node once, its out-edges beneath) — readable and stable, never a flapping
// pseudo-physics layout. Both share the roster/edge styling.
function renderDiagram(ctx: RenderContext, node: DiagramNode): TextRenderable {
  const chunks = node.layout === "layered" ? diagramLayeredChunks(node) : diagramForceChunks(node);
  return chunksText(ctx, chunks, "(empty diagram)\n");
}

// Longest-path rank from any source (no incoming edge), cycle-guarded. Deterministic depth.
function rankByDepth(
  nodes: readonly GraphVertex[],
  edges: readonly { from: string; to: string }[],
): Map<string, number> {
  const depth = new Map<string, number>();
  const compute = (id: string, guard: Set<string>): number => {
    if (depth.has(id)) return depth.get(id) as number;
    if (guard.has(id)) return 0;
    guard.add(id);
    const incoming = edges.filter((e) => e.to === id);
    const d =
      incoming.length === 0 ? 0 : 1 + Math.max(...incoming.map((e) => compute(e.from, guard)));
    depth.set(id, d);
    return d;
  };
  for (const n of nodes) compute(n.id, new Set());
  return depth;
}

function diagramLayeredChunks(node: DiagramNode): TextChunk[] {
  const depth = rankByDepth(node.nodes, node.edges);
  const ordered = [...node.nodes].sort(
    (a, b) => (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0) || a.id.localeCompare(b.id),
  );
  const out: TextChunk[] = [];
  for (const v of ordered) {
    const d = depth.get(v.id) ?? 0;
    out.push(plain("  ".repeat(d)), rosterChunk(node.nodes, v.id), plain("\n"));
    for (const e of node.edges.filter((edge) => edge.from === v.id)) {
      out.push(
        plain(`${"  ".repeat(d + 1)}└→ `),
        rosterChunk(node.nodes, e.to),
        e.label ? plain(" ") : plain(""),
        edgeLabelChunk(e.state, e.label ? `(${e.label})` : ""),
        plain("\n"),
      );
    }
  }
  return out;
}

function diagramForceChunks(node: DiagramNode): TextChunk[] {
  const out: TextChunk[] = [];
  for (const v of node.nodes) {
    out.push(plain("● "), rosterChunk(node.nodes, v.id), plain("\n"));
    for (const e of node.edges.filter((edge) => edge.from === v.id)) {
      out.push(
        plain("  ─ "),
        rosterChunk(node.nodes, e.to),
        e.label ? plain(" ") : plain(""),
        edgeLabelChunk(e.state, e.label ? `(${e.label})` : ""),
        plain("\n"),
      );
    }
  }
  return out;
}

// tree: an explicit parent→children hierarchy drawn with ├─ └─ box-drawing (the §4 ASCII tree).
// Structure is nested by construction (root.children), so unlike graph layout:"tree" no edge
// inference happens — file trees / syntax trees / org charts render directly. Highlight = bold
// accent, dim = de-emphasized, per item state.
function renderTree(ctx: RenderContext, node: TreeNode): TextRenderable {
  const out: TextChunk[] = [];
  const itemChunk = (item: TreeNodeItem): TextChunk => {
    if (item.state === "highlight") return bold(fg(theme.accent)(item.label));
    if (item.state === "dim") return dimChunk(item.label);
    return fg(theme.text)(item.label);
  };
  const walk = (item: TreeNodeItem, prefix: string, last: boolean, top: boolean): void => {
    const branch = top ? "" : last ? "└─ " : "├─ ";
    out.push(plain(prefix + branch), itemChunk(item), plain("\n"));
    const kids = item.children ?? [];
    const childPrefix = top ? "" : prefix + (last ? "   " : "│  ");
    kids.forEach((k, i) => {
      walk(k, childPrefix, i === kids.length - 1, false);
    });
  };
  walk(node.root, "", true, true);
  return chunksText(ctx, out, "(empty tree)\n");
}

// state-diagram: a finite-state machine. The initial state gets an entry arrow (● →), the active
// state (state:"highlight") reads in bold accent, and every transition is a labeled directed edge
// (`state -- event --> state`). The interpreter owns the layout — a deterministic transition
// listing, the readable char-grid analogue of a Mermaid state diagram, not a planar embedding.
function renderStateDiagram(ctx: RenderContext, node: StateDiagramNode): TextRenderable {
  const stateChunk = (id: string): TextChunk => {
    const s = node.states.find((st) => st.id === id);
    const label = s ? s.label : id;
    if (s?.state === "highlight") return bold(fg(theme.accent)(label));
    if (s?.state === "dim") return dimChunk(label);
    return fg(theme.text)(label);
  };
  const out: TextChunk[] = [];
  if (node.initial) {
    out.push(fg(theme.accent)("● → "), stateChunk(node.initial), plain("\n"));
  }
  for (const t of node.transitions) {
    out.push(stateChunk(t.from));
    out.push(t.label ? fg(theme.muted)(`  ── ${t.label} ──▸ `) : fg(theme.muted)("  ──▸ "));
    out.push(stateChunk(t.to), plain("\n"));
  }
  if (node.transitions.length === 0 && !node.initial) {
    for (const s of node.states) out.push(stateChunk(s.id), plain("\n"));
  }
  return chunksText(ctx, out, "(empty state diagram)\n");
}

// causal-loop: a systems-thinking signed digraph. Each edge carries a polarity drawn as a colored
// + (same-direction, correct/green) or − (opposite-direction, wrong/red) on the arrow, and an
// optional loop id; loops are summarized below with an R (reinforcing) / B (balancing) badge so the
// learner can read the feedback structure. Deterministic edge + loop listing.
function renderCausalLoop(ctx: RenderContext, node: CausalLoopNode): TextRenderable {
  const sign = (p: CausalEdge["polarity"]): TextChunk =>
    p === "positive" ? bold(fg(theme.correct)("+")) : bold(fg(theme.wrong)("−"));
  const out: TextChunk[] = [];
  for (const e of node.edges) {
    out.push(rosterChunk(node.nodes, e.from), fg(theme.muted)(" ──"), sign(e.polarity));
    out.push(fg(theme.muted)("──▸ "), rosterChunk(node.nodes, e.to));
    if (e.label) out.push(plain(" "), edgeLabelChunk(e.state, `(${e.label})`));
    if (e.loop) out.push(fg(theme.muted)(` {${e.loop}}`));
    out.push(plain("\n"));
  }
  for (const l of node.loops ?? []) {
    const badge =
      l.kind === "reinforcing" ? bold(fg(theme.wrong)("R")) : bold(fg(theme.accent)("B"));
    out.push(fg(theme.muted)("loop "), fg(theme.text)(l.id), plain(" ["), badge, plain("]"));
    if (l.label) out.push(fg(theme.muted)(`: ${l.label}`));
    out.push(plain("\n"));
  }
  if (node.edges.length === 0 && (node.loops ?? []).length === 0) {
    for (const n of node.nodes) out.push(rosterChunk(node.nodes, n.id), plain("\n"));
  }
  return chunksText(ctx, out, "(empty causal loop)\n");
}

// flow / Sankey: width-proportional flows between nodes. Each link's `value` maps to a band of
// block glyphs (the magnitude is the width — the agent supplies values, the interpreter owns the
// pixels), the largest value spanning FLOW_W. Suits energy/material/traffic flow. Deterministic:
// widths are a pure function of the values. Highlight bolds the band.
const FLOW_W = 24;

function renderFlow(ctx: RenderContext, node: FlowNode): TextRenderable {
  const max = Math.max(0, ...node.links.map((l) => l.value));
  const span = max || 1;
  const srcW = Math.max(0, ...node.links.map((l) => labelOfId(node.nodes, l.from).length));
  const out: TextChunk[] = [];
  for (const l of node.links) {
    const width = Math.max(l.value > 0 ? 1 : 0, Math.round((l.value / span) * FLOW_W));
    const band = "█".repeat(width);
    out.push(
      rosterChunk(node.nodes, l.from),
      plain(" ".repeat(Math.max(1, srcW + 1 - labelOfId(node.nodes, l.from).length))),
      l.state === "highlight" ? bold(fg(theme.accent)(band)) : fg(theme.accent)(band),
      fg(theme.muted)(` ${l.value} ▸ `),
      rosterChunk(node.nodes, l.to),
    );
    if (l.label) out.push(plain(" "), edgeLabelChunk(l.state, `(${l.label})`));
    out.push(plain("\n"));
  }
  if (node.links.length === 0) {
    for (const n of node.nodes) out.push(rosterChunk(node.nodes, n.id), plain("\n"));
  }
  return chunksText(ctx, out, "(empty flow)\n");
}

function labelOfId(nodes: readonly GraphVertex[], id: string): string {
  return nodes.find((n) => n.id === id)?.label ?? id;
}

// sequence-diagram: the codebase request-trace shape (§3e). Participants are column lifelines in
// the given order; messages are arrows in temporal order, each row showing the from/to participant
// labels and the message, with the arrow glyph carrying the kind (sync ──▸, async ╌▸, return ◂──).
// A header lists the participants left-to-right so the order is legible. Deterministic: a frame is
// the ordered message list. Highlight bolds the row's message.
function renderSequenceDiagram(ctx: RenderContext, node: SequenceDiagramNode): TextRenderable {
  const labelOf = (id: string): string => node.participants.find((p) => p.id === id)?.label ?? id;
  const arrow = (k: SequenceMessage["kind"]): string =>
    k === "return" ? "◂╌╌" : k === "async" ? "╌╌▸" : "──▸";
  const out: TextChunk[] = [];
  if (node.participants.length > 0) {
    node.participants.forEach((p, i) => {
      out.push(fg(theme.title)(p.label));
      if (i < node.participants.length - 1) out.push(fg(theme.border)("  │  "));
    });
    out.push(plain("\n"));
    out.push(fg(theme.border)("─".repeat(40)), plain("\n"));
  }
  node.messages.forEach((m, i) => {
    const head = `${String(i + 1).padStart(2)}. `;
    out.push(fg(theme.muted)(head));
    out.push(fg(theme.text)(labelOf(m.from)));
    out.push(fg(theme.accent)(` ${arrow(m.kind)} `));
    out.push(fg(theme.text)(labelOf(m.to)), fg(theme.muted)(": "));
    out.push(m.state === "highlight" ? bold(fg(theme.accent)(m.label)) : fg(theme.text)(m.label));
    out.push(plain("\n"));
  });
  return chunksText(ctx, out, "(empty sequence diagram)\n");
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
  // Supply the extension-outline resolver so a degraded INSTALLED-extension node lands on its OWN
  // registered outline (e.g. `venn: a ∩ b`) rather than the schema's bare `[type]` floor (roadmap 06).
  // The schema can't reach an extension type; the renderer carries the registered renderers, so it
  // bridges the two here. An unregistered/missing type returns undefined and falls to `[type]` — the
  // ladder still always lands.
  const outline = sceneTextOutline(scene, {
    throughStep,
    gatePrompt,
    extensionOutline: extensionNodeOutline,
  });
  for (const line of outline.split("\n")) {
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

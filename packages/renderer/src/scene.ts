import {
  BoxRenderable,
  dim as dimChunk,
  fg,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import {
  applyScenePatch,
  type CodeNode,
  type CodeRegion,
  type Scene,
  type ScenePatch,
  sceneTextOutline,
} from "@tuitor/schemas";
import { theme } from "./theme";

// The Scene interpreter (roadmap 01; plans/09): the renderer-side adapter behind the Canvas
// for the v0.1 `code` node. It renders a source block with highlight/dim regions and gutter
// annotations, applies JSON-Patch updates incrementally (never a full re-send), and degrades
// mechanically to the static text outline when the node fails to render (the T2 rung of the
// degradation ladder, doc 6 §2 — always lands somewhere useful, never a crash).
//
// On @opentui/core 0.4.1: the package ships a `CodeRenderable` backed by an *async*
// tree-sitter client whose highlight pass is a Promise (`highlightingDone`) and which loads
// grammar WASM at runtime. That is two problems for us: it is nondeterministic (golden frames
// would flap on async highlight timing), and it expresses *syntax* highlighting — token
// colors — not our region model (highlight/dim a learner's attention by line/span, plus
// gutter notes), which is the whole point of the code-walkthrough node. So we render plain
// styled text with our own region handling over `TextRenderable`, matching the markdown
// Prefab's deterministic approach. (Noted as a deviation; tree-sitter syntax coloring can
// layer under our regions later without changing this seam.)

// Highlight wins over dim on the same cell (attention beats de-emphasis). A line with neither
// renders in the base text color. Out-of-bounds regions (a line past the source, a column past
// the line) are dropped, never a crash: the agent must not be able to crash a render, and the
// doc's degradation mandate says land somewhere useful. (Decision noted; tested both ways.)
type Span = { startCol: number; endCol: number; style: "highlight" | "dim" };

export class SceneRenderable extends BoxRenderable {
  private scene: Scene;
  private readonly gutterCol: TextRenderable;
  private readonly sourceCol: TextRenderable;

  constructor(ctx: RenderContext, scene: Scene) {
    super(ctx, {
      id: "scene",
      border: true,
      borderColor: theme.border,
      title: "code",
      titleColor: theme.title,
      flexDirection: "row",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
    });
    this.scene = scene;
    this.gutterCol = new TextRenderable(ctx, { flexShrink: 0 });
    this.sourceCol = new TextRenderable(ctx, { wrapMode: "none", flexGrow: 1 });
    this.add(this.gutterCol);
    this.add(this.sourceCol);
    this.redraw();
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

  private redraw(): void {
    const node = this.scene.root;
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
    this.gutterCol.content = { chunks: gutterChunks } as StyledText;
    this.sourceCol.content = { chunks: sourceChunks } as StyledText;
  }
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

// Mechanical degradation (doc 6 §2): when the `code` node cannot render, the interpreter
// falls back to the static text outline — source plus inline gutter notes, no styling, no
// model. This is the renderer's last rung before plain markdown; it always succeeds.
export function sceneFloor(ctx: RenderContext, scene: Scene): BoxRenderable {
  const root = new BoxRenderable(ctx, {
    id: "scene-floor",
    border: true,
    borderColor: theme.border,
    title: "code (text outline)",
    titleColor: theme.muted,
    flexDirection: "column",
    width: "100%",
    paddingLeft: 1,
    paddingRight: 1,
  });
  const chunks: TextChunk[] = [];
  for (const line of sceneTextOutline(scene).split("\n")) {
    chunks.push(fg(theme.text)(line), plain("\n"));
  }
  root.add(new TextRenderable(ctx, { wrapMode: "none", content: { chunks } as StyledText }));
  return root;
}

// Mount a Scene, degrading to the text outline if the styled render throws for any reason
// (the Canvas's mechanical floor for T2). The renderer never crashes the session on a bad
// Scene — it lands on the outline.
export function mountScene(ctx: RenderContext, scene: Scene): BoxRenderable {
  try {
    return new SceneRenderable(ctx, scene);
  } catch {
    return sceneFloor(ctx, scene);
  }
}

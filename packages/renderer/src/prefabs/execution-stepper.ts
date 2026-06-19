import {
  BoxRenderable,
  bold,
  dim,
  fg,
  type KeyEvent,
  type Renderable,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { ExecutionFrame, ExecutionStepperProps } from "@tuitor/schemas";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";
import { cueLine, doneCue, exploratoryCue } from "./cue";

// Execution-stepper Prefab (slice R3; catalog §4 — the Python-Tutor model, highest value for
// coding). The learner pages a precomputed execution trace frame by frame, watching the machine
// state mutate against the highlighted current line: a code panel on the left with the current line
// marked, the call stack + its locals and the live heap on the right, and a step fwd/back affordance
// at the bottom. The agent authored the frames (no live interpreter in the render loop — the
// agent-out-of-render-loop invariant); the renderer only renders + pages them.
//
// Engagement is the point (§3d): a frame may carry a `predict` that gates its reveal behind a
// learner prediction, exactly like a worked-example step — the learner types a prediction and
// commits before the frame's machine state is shown. A plain frame reveals on entry. Warm-resume
// (ADR-0013) re-seeds the paged-to frame and any in-progress prediction.
//
// Determinism: a frame is a pure function of the props (the trace) and the paged-to index — no
// async layout, no clock — so golden char frames (a base frame, a stepped frame, a gated frame)
// snapshot stably. The degradation ladder always lands: a render that throws falls to the mechanical
// markdown outline (stepperMarkdown), the same posture the Scene interpreter takes.

export type { ExecutionStepperProps } from "@tuitor/schemas";

export const executionStepperPrefab: PrefabDef<ExecutionStepperProps> = {
  manifest: prefabManifest({
    name: "execution-stepper",
    description:
      "A precomputed execution trace paged frame by frame: code with the current line, the call stack, locals, and the heap.",
    propsSchema: {
      type: "object",
      properties: {
        source: { type: "string" },
        language: { type: "string" },
        frames: { type: "array", items: { type: "object" } },
      },
      required: ["version", "source", "language", "frames"],
    },
    events: [{ name: "stepped", payloadSchema: { type: "object" } }],
  }),
  mount({ ctx, props, onContinue, onComplete }) {
    return new ExecutionStepperRenderable(ctx, props, onContinue, onComplete);
  },
};

class ExecutionStepperRenderable extends BoxRenderable {
  // -1 is the base (before any frame), mirroring the Scene/worked-example base convention; the
  // first frame is index 0. Public so a warm-resume restore can be asserted.
  frame = -1;
  // The in-progress prediction text on a `predict` frame, before the learner commits to reveal.
  prediction = "";
  // Whether the CURRENT frame's machine state is revealed (a plain frame reveals on entry; a
  // predict frame reveals on commit). Gates the step keys vs the prediction buffer.
  private revealed = false;
  private readonly body: BoxRenderable;
  private readonly statusLine: TextRenderable;
  // The advancement cue line (G10): the step keys + "[enter] continue · [tab] message tutor".
  private readonly cueLineView: TextRenderable;
  // Latched so the continue wake fires once after the learner reaches the end of the trace.
  private continued = false;
  // Latched so the completion edge fires once when paging first lands on the last frame (a re-render of
  // the terminal frame never re-raises the shell's [n] hint).
  private completed = false;

  constructor(
    ctx: RenderContext,
    private readonly props: ExecutionStepperProps,
    // The explicit-continue wake (G10/G11): after paging to the last frame the learner presses [enter] or
    // [n] to continue, emitting a widget_continue so the agent renders the next step. Absent on a non-live
    // mount (the trace still pages; only the continue is inert). [enter]/[n] mid-trace stays the predict
    // commit / a plain step — only the last-frame [enter]/[n] continues.
    private readonly onContinue?: () => void,
    // The completion edge: fired once when paging reaches the last frame, so the host raises the "[n] next
    // part" hint by the input. Absent on a non-live mount.
    private readonly onComplete?: () => void,
  ) {
    super(ctx, {
      id: "execution-stepper",
      border: true,
      borderColor: theme.border,
      title: `execution · ${props.language}`,
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
      focusedBorderColor: theme.accent,
    });
    this.body = new BoxRenderable(ctx, { flexDirection: "column", width: "100%" });
    this.add(this.body);
    this.statusLine = new TextRenderable(ctx, { content: "" });
    this.add(this.statusLine);
    // The consistent advancement cue (G10): tells the learner to step through then [enter] to continue,
    // and always keeps "[tab] message tutor" reachable+discoverable while the stepper holds focus.
    this.cueLineView = new TextRenderable(ctx, {
      content: cueLine(exploratoryCue(props.continueCue)),
    });
    this.add(this.cueLineView);

    // Warm-resume restore (ADR-0013): re-seed the paged-to frame and any in-progress prediction. An
    // out-of-range frame is clamped (never a crash); a restored predict frame with a prediction
    // comes back past its gate, as the learner left it.
    if (props.restore?.frame !== undefined) {
      this.frame = Math.max(-1, Math.min(props.frames.length - 1, props.restore.frame));
      if (props.restore.prediction !== undefined) this.prediction = props.restore.prediction;
      const f = this.current();
      this.revealed = !f?.predict || this.prediction.length > 0;
    }
    this.redraw();
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private current(): ExecutionFrame | undefined {
    return this.frame >= 0 && this.frame < this.props.frames.length
      ? this.props.frames[this.frame]
      : undefined;
  }

  private handleKey(k: KeyEvent): void {
    const f = this.current();
    // On a predict frame that has not been revealed, the learner is typing a prediction; [enter]
    // commits it (reveals the machine state). A single character / space edits the buffer.
    if (f?.predict && !this.revealed) {
      if (k.name === "return") {
        this.revealed = true;
        this.redraw();
        return;
      }
      if (k.name === "backspace") {
        this.prediction = this.prediction.slice(0, -1);
        this.redraw();
        return;
      }
      if ((k.name.length === 1 || k.name === "space") && !k.ctrl && !k.meta) {
        this.prediction += k.name === "space" ? " " : k.name;
        this.redraw();
        return;
      }
      return;
    }
    // At the last frame (revealed, no pending prediction), [enter] OR [n] is the explicit continue (G10/
    // G11): there is nowhere further to step, so it emits the widget_continue wake once (latched) and the
    // agent renders the next step. This sits ABOVE the generic step below so a last-frame [n] continues
    // instead of being a clamped no-op step. Before the end, [enter] is not bound here and [n] steps.
    if ((k.name === "return" || k.name === "n") && this.frame === this.props.frames.length - 1) {
      if (this.continued) return;
      this.continued = true;
      this.onContinue?.();
      return;
    }
    // Otherwise n/[space]/[right] steps forward, p/[left] steps back (the Scene-walkthrough keys).
    if (k.name === "n" || k.name === "space" || k.name === "right") this.step(1);
    else if (k.name === "p" || k.name === "left") this.step(-1);
  }

  private step(delta: number): void {
    const next = Math.max(-1, Math.min(this.props.frames.length - 1, this.frame + delta));
    if (next === this.frame) return;
    this.frame = next;
    this.prediction = "";
    const f = this.current();
    // A plain frame reveals on entry; a predict frame waits for the learner's prediction first.
    this.revealed = !f?.predict;
    this.redraw();
    // Paging just reached the last frame — fire the completion edge once so the host raises the "[n] next
    // part" hint. Latched so stepping back-and-forth across the end never re-fires it.
    if (this.frame === this.props.frames.length - 1 && !this.completed) {
      this.completed = true;
      this.onComplete?.();
    }
  }

  private redraw(): void {
    // Rebuild the body from the current frame. A render path that throws (a renderer bug, never a
    // bad prop — props are schema-validated) degrades in place to the mechanical markdown outline,
    // the T2/markdown rung of the ladder, rather than crashing the live session.
    this.body.getChildren().forEach((c) => {
      this.body.remove(c.id);
      (c as Renderable).destroyRecursively();
    });
    try {
      for (const child of this.frameBody()) this.body.add(child);
    } catch {
      this.body.add(
        new TextRenderable(this.ctx, {
          wrapMode: "word",
          content: { chunks: [fg(theme.text)(stepperMarkdown(this.props))] } as StyledText,
        }),
      );
    }
    this.statusLine.content = this.renderStatus();
  }

  private frameBody(): Renderable[] {
    if (this.frame < 0) {
      return [
        new TextRenderable(this.ctx, {
          wrapMode: "none",
          content: codePanel(this.props.source, undefined),
        }),
        new TextRenderable(this.ctx, {
          content: { chunks: [dim(`a trace in ${this.props.frames.length} frames`)] } as StyledText,
        }),
      ];
    }
    const f = this.props.frames[this.frame] as ExecutionFrame;
    const code = new TextRenderable(this.ctx, {
      wrapMode: "none",
      content: codePanel(this.props.source, f.currentLine),
    });
    // A predict frame that is not yet revealed shows ONLY the code (the current line) + the predict
    // prompt — the stack/heap (the consequence) stays gated until the learner commits.
    if (f.predict && !this.revealed) {
      return [
        code,
        new TextRenderable(this.ctx, {
          wrapMode: "word",
          content: {
            chunks: [
              fg(theme.text)(f.predict.predictPrompt),
              plain("\n"),
              fg(theme.accent)("predict › "),
              fg(theme.text)(`${this.prediction}▏`),
            ],
          } as StyledText,
        }),
      ];
    }
    const cols = new BoxRenderable(this.ctx, { flexDirection: "row", gap: 2, width: "100%" });
    cols.add(code);
    cols.add(machinePanel(this.ctx, f));
    const out: Renderable[] = [cols];
    if (f.note) {
      out.push(
        new TextRenderable(this.ctx, {
          wrapMode: "word",
          content: { chunks: [fg(theme.muted)(`note: ${f.note}`)] } as StyledText,
        }),
      );
    }
    if (f.output !== undefined) {
      out.push(
        new TextRenderable(this.ctx, {
          wrapMode: "none",
          content: { chunks: [dim("stdout "), fg(theme.text)(f.output)] } as StyledText,
        }),
      );
    }
    return out;
  }

  private renderStatus(): StyledText {
    if (this.frame < 0) return { chunks: [dim("[space] start the trace")] } as StyledText;
    const f = this.current();
    if (f?.predict && !this.revealed) {
      return { chunks: [dim("type your prediction, then [enter] to reveal")] } as StyledText;
    }
    const at = `frame ${this.frame + 1}/${this.props.frames.length}`;
    const last = this.frame === this.props.frames.length - 1;
    const nav = last ? "[p] back" : "[n] next  [p] back";
    // At the terminal frame, surface the forward affordance ("[n] next part   [tab] message tutor") beside
    // the back nav so the learner is never stranded after the trace — the same done-cue every graded widget
    // shows. Mid-trace [n] still steps (the nav reads "[n] next"); only here does [n] mean next part.
    const chunks: TextChunk[] = [fg(theme.accent)(`${at}  `), dim(nav)];
    if (last) chunks.push(fg(theme.text)("   "), ...doneCue().chunks);
    return { chunks } as StyledText;
  }
}

// The code panel: the source with the current line marked (▸ in the gutter + the line bold). Built
// from the code-node region model's two-column shape (gutter + source). `currentLine` is 1-based;
// undefined (the base) marks no line.
function codePanel(source: string, currentLine: number | undefined): StyledText {
  const chunks: TextChunk[] = [];
  source.split("\n").forEach((text, i) => {
    const lineNo = i + 1;
    const here = lineNo === currentLine;
    chunks.push(here ? bold(fg(theme.accent)("▸ ")) : dim("  "));
    chunks.push(fg(theme.muted)(`${String(lineNo).padStart(3)} `));
    chunks.push(here ? bold(fg(theme.title)(text)) : fg(theme.text)(text));
    chunks.push(plain("\n"));
  });
  return { chunks } as StyledText;
}

// The machine panel: the call stack (innermost frame last, the way a learner reads a traceback) with
// each frame's locals, then the heap objects below. Hand-laid plain text for determinism.
function machinePanel(ctx: RenderContext, frame: ExecutionFrame): BoxRenderable {
  const box = new BoxRenderable(ctx, {
    flexDirection: "column",
    flexShrink: 0,
    border: true,
    borderColor: theme.border,
    title: "machine",
    titleColor: theme.muted,
    paddingLeft: 1,
    paddingRight: 1,
  });
  const chunks: TextChunk[] = [];
  chunks.push(bold(fg(theme.title)("stack")), plain("\n"));
  if (frame.stack.length === 0) chunks.push(dim("(empty)"), plain("\n"));
  frame.stack.forEach((sf, i) => {
    const top = i === frame.stack.length - 1;
    chunks.push(top ? bold(fg(theme.accent)(`▸ ${sf.func}`)) : fg(theme.text)(`  ${sf.func}`));
    chunks.push(plain("\n"));
    if (sf.vars.length === 0) chunks.push(dim("    (no locals)"), plain("\n"));
    for (const v of sf.vars) {
      chunks.push(fg(theme.muted)(`    ${v.name} = `), fg(theme.text)(v.value), plain("\n"));
    }
  });
  if (frame.heap && frame.heap.length > 0) {
    chunks.push(plain("\n"), bold(fg(theme.title)("heap")), plain("\n"));
    for (const o of frame.heap) {
      const kind = o.kind ? ` ${o.kind}` : "";
      chunks.push(fg(theme.accent)(`  ${o.id}`), fg(theme.muted)(`${kind} {`), plain("\n"));
      for (const v of o.fields) {
        chunks.push(fg(theme.muted)(`    ${v.name}: `), fg(theme.text)(v.value), plain("\n"));
      }
      chunks.push(fg(theme.muted)("  }"), plain("\n"));
    }
  }
  box.add(new TextRenderable(ctx, { wrapMode: "none", content: { chunks } as StyledText }));
  return box;
}

function plain(s: string): TextChunk {
  return fg(theme.text)(s);
}

// Mechanical markdown degradation (the bottom of the ladder for the stepper, doc 6 §2): every frame
// listed in order — the current line of source, the stack with locals, the heap, and any note/output
// — as plain markdown. No model, no styling; it always succeeds. A `predict` frame shows its prompt
// in place of the gated state (honest gate degradation, mirroring the Scene outline). Exported so the
// degrade-to-markdown landing is assertable without a renderer.
export function stepperMarkdown(props: ExecutionStepperProps): string {
  const lines = props.source.split("\n");
  const out: string[] = [`**execution trace** (${props.language})`];
  props.frames.forEach((f, i) => {
    out.push(`\n### frame ${i + 1} — line ${f.currentLine}`);
    out.push("```");
    out.push(lines[f.currentLine - 1] ?? "");
    out.push("```");
    if (f.predict) {
      out.push(`> predict: ${f.predict.predictPrompt}`);
      return; // the machine state for this frame is gated behind the prediction
    }
    for (const sf of f.stack) {
      const vars = sf.vars.map((v) => `${v.name}=${v.value}`).join(", ");
      out.push(`- ${sf.func}(${vars})`);
    }
    for (const o of f.heap ?? []) {
      const fields = o.fields.map((v) => `${v.name}: ${v.value}`).join(", ");
      out.push(`- heap ${o.id}${o.kind ? ` (${o.kind})` : ""} { ${fields} }`);
    }
    if (f.note) out.push(`note: ${f.note}`);
    if (f.output !== undefined) out.push(`stdout: ${f.output}`);
  });
  return out.join("\n");
}

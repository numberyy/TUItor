import {
  BoxRenderable,
  bold,
  dim,
  fg,
  type KeyEvent,
  type RenderContext,
  type StyledText,
  TextareaRenderable,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { AttemptContext, CodeActivity, HintLadder, RunResult } from "@tuitor/schemas";
import type { DispatchClient } from "../client";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";
import { cueLine, doneCue } from "./cue";
import { hintAffordance } from "./hint";
import { outputPrefab, sourceGutter } from "./output";
import { runGuarded } from "./run-guarded";

// Editor Prefab (v0.2; roadmap 02 editor pane; doc 3 UX). Drives the three code activity shapes
// over one TextareaRenderable, all graded by execution through Dispatch — the widget never decides
// correctness (plans/08): it submits the learner's text and the daemon's sandbox grades it.
//
//   predict_output — read-only source shown above; the textarea is the learner's predicted stdout;
//     [enter] submits, the daemon runs the source and compares (gradeCodeAttempt).
//   fix_this       — the broken source loads into the editable textarea; [ctrl-enter] runs it
//     against the body's execution check.
//   fill_in_blank  — a template with ONE editable hole between a frozen prefix and suffix; the
//     textarea holds only the hole's text and the submit assembles prefix+hole+suffix.
//
// Simplification (documented): fill_in_blank supports a SINGLE editable region (the body's
// `region` [start,end] span into `starter`); multi-hole templates are not v0.2. With no region the
// whole source is editable (the fix_this shape). [r] runs without grading (a scratch run); the run
// output mounts inline via the output prefab. Hints reuse the shared affordance (prefabs/hint.ts).

// The editable textarea height cap (Phase 3b — bound the active activity): a long fix_this source would
// otherwise size the textarea to its full line count and eat the whole bounded stage / screen. Clamp it
// so a long source scrolls WITHIN the textarea instead of growing without bound; a short snippet still
// gets a snug box (the Math.max(3, …) floor below).
const EDITOR_MAX_ROWS = 16;

export type EditorProps = {
  item: string;
  activity: string;
  prompt: string;
  context: AttemptContext;
  hints: HintLadder;
  shape: CodeActivity;
  source: string;
  language: "js" | "ts";
  // fill_in_blank only: the [start,end] character span of `source` that is the editable hole.
  region?: { start: number; end: number };
  // Warm-resume restore: the in-progress editor text (ADR-0013), re-seeded on re-mount.
  restore?: { text?: string };
};

export const editorPrefab: PrefabDef<EditorProps> = {
  manifest: prefabManifest({
    name: "editor",
    description: "A code editor for fix-this, predict-output, and fill-in-the-blank exercises.",
    propsSchema: {
      type: "object",
      properties: { item: { type: "string" }, shape: { type: "string" } },
      required: ["item", "shape", "source"],
    },
    events: [
      { name: "attempted", payloadSchema: { type: "object" } },
      { name: "hint_taken", payloadSchema: { type: "object" } },
    ],
  }),
  mount({ ctx, props, client, onContinue, onComplete }) {
    return new EditorRenderable(ctx, props, client, onContinue, onComplete);
  },
};

class EditorRenderable extends BoxRenderable {
  // The editable text: for predict_output it is the prediction, for fix_this the whole source, for
  // fill_in_blank only the hole. Public-readable so a warm-resume restore is assertable.
  readonly editor: TextareaRenderable;
  private submitted = false;
  private hintsUsed = 0;
  private readonly hint;
  private readonly statusLine: TextRenderable;
  private outputPane: BoxRenderable | undefined;
  private busy = false;
  // fill_in_blank: the frozen text around the hole, assembled with the editor's text on submit.
  private readonly prefix: string;
  private readonly suffix: string;
  // The forward affordance latch (felt-stuck core): fired once so a double-[n] in the done state advances
  // the lesson once. onComplete is edge-fired inline at the graded transition (one call site).
  private continued = false;

  constructor(
    ctx: RenderContext,
    private readonly props: EditorProps,
    private readonly client: DispatchClient,
    // The explicit-continue wake (felt-stuck core): once the submission is graded the learner presses [n]
    // to advance, emitting a widget_continue so the agent mounts the next rung. Absent on a non-live mount.
    private readonly onContinue?: () => void,
    // The completion edge: fired once when a submission grades (a refusal/error does NOT grade, so no [n]
    // there), so the host raises the "[n] next part" hint. Absent on a non-live mount.
    private readonly onComplete?: () => void,
  ) {
    super(ctx, {
      id: `editor-${props.item}`,
      border: true,
      borderColor: theme.border,
      title: `editor (${props.shape})`,
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
      focusedBorderColor: theme.accent,
    });

    this.add(
      new TextRenderable(ctx, {
        wrapMode: "word",
        content: { chunks: [bold(fg(theme.text)(props.prompt))] } as StyledText,
      }),
    );

    // Compute the editable hole (fill_in_blank) or the whole editable text. The region is clamped
    // to the source so an out-of-range span never crashes — it degrades to the whole source.
    const region = props.region;
    const inRange =
      props.shape === "fill_in_blank" &&
      region !== undefined &&
      region.start >= 0 &&
      region.end >= region.start &&
      region.end <= props.source.length;
    this.prefix = inRange && region ? props.source.slice(0, region.start) : "";
    this.suffix = inRange && region ? props.source.slice(region.end) : "";
    const hole = inRange && region ? props.source.slice(region.start, region.end) : props.source;

    if (props.shape === "predict_output") {
      // Read-only source above the prediction input.
      this.add(sourceGutter(ctx, props.source));
      this.add(
        new TextRenderable(ctx, {
          content: { chunks: [dim("predict the output:")] } as StyledText,
        }),
      );
    } else if (inRange) {
      // Show the frozen prefix/suffix as context around the editable hole.
      this.add(frozenContext(ctx, this.prefix, this.suffix));
    }

    const initialText = props.restore?.text ?? (props.shape === "predict_output" ? "" : hole);
    this.editor = new TextareaRenderable(ctx, {
      id: `editor-area-${props.item}`,
      // The editable textarea is sized to its content but CLAMPED (Phase 3b — bound the active activity):
      // an unbounded `lines+1` let a long fix_this source render a giant textarea that ate the whole
      // stage/screen. Cap at EDITOR_MAX_ROWS so a long source scrolls within the textarea instead, while
      // a short snippet still gets a snug box (the Math.max floor).
      height:
        props.shape === "predict_output"
          ? 3
          : Math.min(EDITOR_MAX_ROWS, Math.max(3, hole.split("\n").length + 1)),
      width: "100%",
      initialValue: initialText,
      textColor: theme.text,
      backgroundColor: "#1e1e1e",
      focusedBackgroundColor: "#252526",
    });
    this.add(this.editor);

    this.hint = hintAffordance({
      ctx,
      client,
      item: props.item,
      activity: props.activity,
      hints: props.hints,
    });
    this.add(this.hint.view);

    // The advancement cue (G10): the editor auto-advances on submit (the grade wakes the agent); the
    // cue names the submit/run chords and keeps "[tab] message tutor" discoverable while it holds focus.
    this.statusLine = new TextRenderable(ctx, {
      content: cueLine("[ctrl-s] submit  [ctrl-r] run  [ctrl-h] hint"),
    });
    this.add(this.statusLine);

    // The submit/run/hint chords live on the textarea's own onKeyDown: opentui routes keys to the
    // FOCUSED renderable and a renderable's onKeyDown fires for every key it sees (consumed plain
    // typing AND unconsumed control chords), so the editor both types and watches for chords from
    // one handler. The host box is never focused (its onKeyDown would never fire while the textarea
    // holds focus — verified).
    this.editor.onKeyDown = (k) => this.handleKey(k);
  }

  // The editor textarea is the prefab's focus target (the shell focuses the returned root, which we
  // redirect here so typing and the chords both land on the textarea).
  focus(): void {
    this.editor.focus();
  }

  // The full source to execute: predict_output runs the read-only source as authored; the editable
  // shapes assemble the frozen prefix + the editor's text + the frozen suffix (prefix/suffix are
  // empty for fix_this, so it is just the editor's text).
  private assembledSource(): string {
    if (this.props.shape === "predict_output") return this.props.source;
    return this.prefix + this.editor.plainText + this.suffix;
  }

  // The learner's response submitted for grading: their predicted stdout (predict_output) or their
  // edited source (the editable shapes).
  private response(): string {
    if (this.props.shape === "predict_output") return this.editor.plainText;
    return this.assembledSource();
  }

  private handleKey(k: KeyEvent): void {
    // Once graded, the only affordance is [n] next part (a plain key, not a chord). The host onKeyDown
    // runs BEFORE the textarea insert (verified) and preventDefault suppresses it, so a post-submit [n]
    // advances the lesson rather than typing into the now-frozen editor. Latched so a double-[n] fires once.
    if (this.submitted) {
      if (k.name === "n" && !this.continued) {
        this.continued = true;
        k.preventDefault?.();
        this.onContinue?.();
      }
      return;
    }
    if (this.busy || !k.ctrl) return;
    // ctrl-s submits for grading; ctrl-r runs the assembled source without grading (a scratch run);
    // ctrl-h escalates the hint. The textarea owns plain typing — only these control chords are
    // intercepted, so the editor types normally and these never collide with source characters.
    if (k.name === "s") {
      if (!this.submitted) void this.run(() => this.submit());
    } else if (k.name === "r") {
      void this.run(() => this.scratchRun());
    } else if (k.name === "h") {
      this.hintsUsed += 1;
      void this.run(() => this.hint.request());
    }
  }

  private run(action: () => Promise<void>): Promise<void> {
    return runGuarded(
      () => this.busy,
      (b) => {
        this.busy = b;
      },
      this.statusLine,
      action,
    );
  }

  // Submit for execution-checked grading: the daemon runs the code and decides correctness — the
  // widget never grades. The actual run output is mounted inline so the learner sees what really
  // happened beside the verdict.
  private async submit(): Promise<void> {
    const res = (
      await this.client.call({
        method: "gradeCodeAttempt",
        params: {
          item: this.props.item,
          activity: this.props.activity,
          response: this.response(),
          hintsUsed: this.hintsUsed,
          context: this.props.context,
        },
      })
    ).result;
    if (res.outcome === "refusal") {
      this.statusLine.content = { chunks: [fg(theme.muted)(res.refusal.reason)] } as StyledText;
      return;
    }
    if (res.outcome === "error") {
      this.statusLine.content = {
        chunks: [fg(theme.wrong)(`grade failed: ${res.error.message}`)],
      } as StyledText;
      return;
    }
    this.submitted = true;
    const value = res.value as { correct: boolean; run: RunResult };
    this.showOutput(value.run);
    this.statusLine.content = {
      chunks: [
        value.correct ? fg(theme.correct)("✓ correct") : fg(theme.wrong)("✗ not quite"),
        fg(theme.text)("   "),
        ...doneCue().chunks,
      ],
    } as StyledText;
    // The submission graded — fire the completion edge so the host raises the "[n] next part" hint.
    this.onComplete?.();
  }

  // A scratch run: execute the assembled source and show the output, no grade, no Signal.
  private async scratchRun(): Promise<void> {
    const res = (
      await this.client.call({
        method: "runCode",
        params: { source: this.assembledSource(), language: this.props.language },
      })
    ).result;
    if (res.outcome === "error") {
      this.statusLine.content = {
        chunks: [fg(theme.wrong)(`run failed: ${res.error.message}`)],
      } as StyledText;
      return;
    }
    if (res.outcome === "ok") this.showOutput(res.value as RunResult);
  }

  // Mount (or replace) the inline output pane via the output prefab — reuse, never duplicate the
  // source/output rendering.
  private showOutput(result: RunResult): void {
    if (this.outputPane) this.remove(this.outputPane.id);
    this.outputPane = outputPrefab.mount({
      ctx: this.ctx,
      client: this.client,
      props: { source: this.assembledSource(), language: this.props.language, result },
    });
    this.add(this.outputPane);
  }
}

function frozenContext(ctx: RenderContext, prefix: string, suffix: string): TextRenderable {
  const chunks: TextChunk[] = [];
  if (prefix.length > 0) chunks.push(dim(prefix));
  chunks.push(fg(theme.accent)("▮"));
  if (suffix.length > 0) chunks.push(dim(suffix));
  return new TextRenderable(ctx, { wrapMode: "none", content: { chunks } as StyledText });
}

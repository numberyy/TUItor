import {
  BoxRenderable,
  bold,
  dim,
  fg,
  type KeyEvent,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { AttemptContext, HintLadder, WorkedExampleStep } from "@tuitor/schemas";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";
import { cueLine, doneCue } from "./cue";

// Worked-example / step-reveal Prefab (audit P0-2). The first INTERACTIVE prefab that is an ENCODING
// event, not an assessment: every other interactive prefab (quiz/flashcard/editor/explain-back) is a
// scored widget, so before this "make the learner act" meant "quiz them" — no ICAP active-manipulation
// rung. This is a guided example whose path of least resistance is study-then-predict: the learner walks
// an ordered sequence of steps; a step with a `predict` gates its reveal behind a learner prediction
// (predict-then-reveal — the one mechanism that forces engagement before the answer is shown), a plain
// step is read-and-advance. The daemon records the MOUNT as an encoding event (so it satisfies the
// encode-before-test gate, audit P0-1); the widget itself decides no pedagogy — it reveals and advances.
//
// Lifecycle of a predict step: the predict PROMPT is shown with a one-line input; the learner types a
// prediction and commits ([enter]) to reveal the step's `content`, then advances ([space]/[enter]) to the
// next step. A non-predict step shows its `content` immediately and just advances. The final advance
// marks the walkthrough done. Warm-resume re-seeds the walked-to step and any in-progress prediction.

export type WorkedExampleProps = {
  item: string;
  activity: string;
  context: AttemptContext;
  hints: HintLadder;
  prompt: string;
  steps: WorkedExampleStep[];
  restore?: { step?: number; prediction?: string };
};

export const workedExamplePrefab: PrefabDef<WorkedExampleProps> = {
  manifest: prefabManifest({
    name: "worked-example",
    description: "A guided worked example walked step by step, predicting before each reveal.",
    propsSchema: {
      type: "object",
      properties: {
        item: { type: "string" },
        prompt: { type: "string" },
        steps: { type: "array", items: { type: "object" } },
      },
      required: ["item", "prompt", "steps"],
    },
    events: [{ name: "walked", payloadSchema: { type: "object" } }],
  }),
  mount({ ctx, props, onContinue, onComplete }) {
    return new WorkedExampleRenderable(ctx, props, onContinue, onComplete);
  },
};

class WorkedExampleRenderable extends BoxRenderable {
  // -1 is the base state (before the first step), mirroring the Scene walkthrough's base-step convention;
  // steps.length means the walkthrough is done. Public-readable so a warm-resume restore can be asserted.
  step = -1;
  // The in-progress prediction text on a predict step, before the learner commits to reveal. Carried so a
  // warm-resume re-mount comes back exactly as the learner left it.
  prediction = "";
  // Whether the CURRENT step's content has been revealed (a predict step reveals on commit; a plain step
  // reveals on entry). Gates [space]/[enter]: on a predict step the first commit reveals, the next advances.
  private revealed = false;
  // The forward affordance latches (felt-stuck core): `continued` fires the next-part wake once so a
  // double-[n] in the done state advances once; `completed` fires the onComplete edge once so a re-render
  // of the terminal frame never re-raises the shell's [n] hint.
  private continued = false;
  private completed = false;
  private readonly bodyLine: TextRenderable;
  private readonly statusLine: TextRenderable;

  constructor(
    ctx: RenderContext,
    private readonly props: WorkedExampleProps,
    // The explicit-continue wake (felt-stuck core): in the DONE state the learner presses [n] to advance,
    // which emits a widget_continue so the agent mounts the next rung. Absent on a non-live mount.
    private readonly onContinue?: () => void,
    // The completion edge: fired once when the final advance lands the walk in its done state, so the host
    // surfaces the "[n] next part" hint by the input. Absent on a non-live mount.
    private readonly onComplete?: () => void,
  ) {
    super(ctx, {
      id: `worked-example-${props.item}`,
      border: true,
      borderColor: theme.border,
      title: "worked example",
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
    this.bodyLine = new TextRenderable(ctx, { wrapMode: "word", content: "" });
    this.add(this.bodyLine);
    this.statusLine = new TextRenderable(ctx, { content: "" });
    this.add(this.statusLine);

    // Warm-resume restore (ADR-0013): re-seed the walked-to step and any in-progress prediction. An
    // out-of-range step is clamped (never a crash); a restored predict step that had a prediction is
    // treated as already revealed so it comes back past its gate, as the learner left it.
    if (props.restore?.step !== undefined) {
      this.step = Math.max(-1, Math.min(props.steps.length, props.restore.step));
      if (props.restore.prediction !== undefined) this.prediction = props.restore.prediction;
      if (this.step >= 0 && this.step < props.steps.length) {
        const s = props.steps[this.step];
        this.revealed = !s?.predict || this.prediction.length > 0;
      }
    }
    this.repaint();
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private current(): WorkedExampleStep | undefined {
    return this.step >= 0 && this.step < this.props.steps.length
      ? this.props.steps[this.step]
      : undefined;
  }

  private handleKey(k: KeyEvent): void {
    const done = this.step >= this.props.steps.length;
    if (done) {
      // In the terminal state the only affordance is [n] next part — advance the lesson once (latched so a
      // double-[n] fires the wake once). A 0-step walk never reaches here (it shows "nothing to walk").
      if (k.name === "n" && !this.continued) {
        this.continued = true;
        this.onContinue?.();
      }
      return;
    }
    const s = this.current();
    // On a predict step that has not been revealed, the learner is typing a prediction; [enter] commits
    // it (reveals `content`). Plain typing edits the prediction buffer.
    if (s?.predict && !this.revealed) {
      if (k.name === "return") {
        this.revealed = true;
        this.repaint();
        return;
      }
      if (k.name === "backspace") {
        this.prediction = this.prediction.slice(0, -1);
        this.repaint();
        return;
      }
      // A single character, or the space key as a literal space (the predict buffer is free text, so a
      // space is typing, not an advance — advance only ever happens past the gate).
      if ((k.name.length === 1 || k.name === "space") && !k.ctrl && !k.meta) {
        this.prediction += k.name === "space" ? " " : k.name;
        this.repaint();
        return;
      }
      return;
    }
    // Otherwise [space]/[enter] advances to the next step (or, before the first step, starts the walk).
    if (k.name === "space" || k.name === "return") {
      this.step += 1;
      this.prediction = "";
      const next = this.current();
      // A plain step reveals on entry; a predict step waits for the learner's prediction first.
      this.revealed = !next?.predict;
      this.repaint();
      // The final advance crossed into the done state — fire the completion edge once so the host raises
      // the "[n] next part" hint. Latched so no re-render re-fires it.
      if (this.step >= this.props.steps.length && !this.completed) {
        this.completed = true;
        this.onComplete?.();
      }
    }
  }

  private repaint(): void {
    this.bodyLine.content = this.renderBody();
    this.statusLine.content = this.renderStatus();
  }

  private renderBody(): StyledText {
    // A 0-step worked-example must DEGRADE HONESTLY, never dead-end as a misleading "done" stub (the
    // degradation-ladder invariant: a slip never strands the learner). The daemon precondition blocks
    // authoring this, but a render guard keeps the floor honest — an explicit empty placeholder, not the
    // terminal "— end of the worked example —" that falsely implies completed study. Healthy worked-
    // examples (steps>=1) never enter this branch, so their frames stay byte-identical.
    if (this.props.steps.length === 0) {
      return {
        chunks: [fg(theme.muted)("(this worked example has no steps to show)")],
      } as StyledText;
    }
    if (this.step < 0) {
      return {
        chunks: [dim(`a worked example in ${this.props.steps.length} steps`)],
      } as StyledText;
    }
    if (this.step >= this.props.steps.length) {
      return { chunks: [fg(theme.muted)("— end of the worked example —")] } as StyledText;
    }
    const s = this.props.steps[this.step];
    const heading = `step ${this.step + 1}/${this.props.steps.length}`;
    const chunks: TextChunk[] = [fg(theme.accent)(`${heading}\n`)];
    if (s?.predict && !this.revealed) {
      // Study-then-predict: the predict prompt + the learner's in-progress prediction, before the reveal.
      chunks.push(
        fg(theme.text)(s.predict.predictPrompt),
        fg(theme.text)("\n"),
        fg(theme.accent)("predict › "),
        fg(theme.text)(`${this.prediction}▏`),
      );
      return { chunks } as StyledText;
    }
    // Revealed: show the (predicted-against) prediction faintly above the revealed content.
    if (s?.predict && this.prediction.length > 0) {
      chunks.push(dim(`you predicted: ${this.prediction}\n`));
    }
    chunks.push(fg(theme.text)(s?.content ?? ""));
    return { chunks } as StyledText;
  }

  private renderStatus(): StyledText {
    // The advancement cue (G10): a worked example advances step-by-step on [space] (its mount is an
    // encoding event, so finishing wakes the agent). The walkable states name the [space] action and
    // keep "[tab] message tutor" discoverable; the prediction-typing and terminal states stay plain.
    // A 0-step walk has nothing to advance through (handleKey is a no-op because `done` is true from the
    // start when length===0), so do not offer "[space] start" into an empty walk — show an honest cue.
    if (this.props.steps.length === 0) {
      return { chunks: [fg(theme.muted)("nothing to walk")] } as StyledText;
    }
    if (this.step < 0) {
      return cueLine("[space] start");
    }
    if (this.step >= this.props.steps.length) {
      // Done: offer the forward affordance ("[n] next part   [tab] message tutor") so the learner is never
      // stranded after the walk — the same cue every graded widget's terminal state shows.
      return doneCue();
    }
    const s = this.props.steps[this.step];
    if (s?.predict && !this.revealed) {
      return { chunks: [dim("type your prediction, then [enter] to reveal")] } as StyledText;
    }
    const last = this.step === this.props.steps.length - 1;
    return cueLine(last ? "[space] finish" : "[space] next step");
  }
}

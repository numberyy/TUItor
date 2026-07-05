import {
  BoxRenderable,
  bold,
  dim,
  fg,
  type KeyEvent,
  type RenderContext,
  type StyledText,
  TextRenderable,
} from "@opentui/core";
import type { AttemptContext, HintLadder } from "@tuitor/schemas";
import type { DispatchClient } from "../client";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";
import { cueLine, doneCue } from "./cue";
import { hintAffordance } from "./hint";
import { runGuarded } from "./run-guarded";

// Quiz Prefab: multiple-choice and short-answer. Arrow keys move the MCQ selection, Enter
// submits, [h] asks for the next hint, [r] asks to reveal. The widget never decides
// pedagogy — for an MCQ it computes the *mechanical* deterministic outcome (chosen index ==
// answer index; this is the deterministic Grader adapter, "plain code grades it" from the
// CONTEXT dialogue, not a pedagogy judgment) and submits an `attempted` Signal. A short
// answer is free text and is NOT mechanically checkable by the prefab (plans/08: free text
// is the judged path; ADR-0012: it needs a model). v0.1 has no client-side judge, so the
// prefab must never invent a grade. Instead Enter submits the typed text and reveals the
// model answer; the learner then self-grades on the two-button "Missed it / Got it" scale
// (plans/08 self-asserted mapping → again / good) — the grade decision stays learner-side,
// never in the widget. Reveal is gated server-side: the widget asks `mayReveal` and renders
// the Refusal verbatim when there is no prior attempt.

export type QuizProps = {
  item: string;
  activity: string;
  prompt: string;
  context: AttemptContext;
  hints: HintLadder;
  // MCQ: render options, grade by index. Short-answer: free text, self-asserted.
  mode: { format: "mcq"; options: string[]; answerIndex: number } | { format: "short" };
  // Warm-resume restore (ADR-0013): the in-progress selection a half-answered quiz had when the
  // learner walked away, re-seeded on re-mount so the quiz comes back exactly as it was. Absent on
  // a fresh mount. The daemon's Canvas snapshot carries handle + placement; this per-Prefab state
  // rides the re-mount the warm-resume flow issues. The selection is local UI state, never graded —
  // submitting still goes through Dispatch.
  restore?: { selected?: number; typed?: string };
};

export const quizPrefab: PrefabDef<QuizProps> = {
  manifest: prefabManifest({
    name: "quiz",
    description: "A multiple-choice or short-answer question with immediate feedback.",
    propsSchema: {
      type: "object",
      properties: { item: { type: "string" }, prompt: { type: "string" } },
      required: ["item", "prompt"],
    },
    events: [
      { name: "attempted", payloadSchema: { type: "object" } },
      { name: "hint_taken", payloadSchema: { type: "object" } },
      { name: "revealed", payloadSchema: { type: "object" } },
    ],
  }),
  mount({ ctx, props, client, onContinue, onComplete }) {
    return new QuizRenderable(ctx, props, client, onContinue, onComplete);
  },
};

class QuizRenderable extends BoxRenderable {
  // The current MCQ selection / typed short-answer. Public-readable so a warm-resume restore can
  // be asserted, and re-seeded from props.restore so a half-answered quiz re-mounts as it was.
  selected = 0;
  typed = "";
  private submitted = false;
  // Short-answer only: after the learner submits text we reveal the model answer and wait for a
  // self-grade keypress. `awaitingSelfGrade` is that window; no attempt Signal has been emitted
  // yet (the widget never grades free text — the learner does).
  private awaitingSelfGrade = false;
  private hintsUsed = 0;
  private readonly hint;
  private readonly optionLine: TextRenderable;
  private readonly statusLine: TextRenderable;
  private busy = false;
  // The forward affordance latch (felt-stuck core): fired once so a double-[n] in the done state advances
  // the lesson once. onComplete is edge-fired inline at the recorded-attempt transition, so it needs no
  // separate latch here (each of MCQ submit / short-answer self-grade fires it exactly once).
  private continued = false;

  constructor(
    ctx: RenderContext,
    private readonly props: QuizProps,
    private readonly client: DispatchClient,
    // The explicit-continue wake (felt-stuck core): once an attempt is RECORDED the learner presses [n] to
    // advance, emitting a widget_continue so the agent mounts the next rung. Absent on a non-live mount.
    private readonly onContinue?: () => void,
    // The completion edge: fired once when an attempt is recorded (MCQ submit, or the short-answer
    // self-grade — NOT the reveal-pending awaitingSelfGrade window), so the host raises the [n] hint.
    private readonly onComplete?: () => void,
  ) {
    super(ctx, {
      id: `quiz-${props.item}`,
      border: true,
      borderColor: theme.border,
      title: "quiz",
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
    this.optionLine = new TextRenderable(ctx, { wrapMode: "word", content: this.renderOptions() });
    this.add(this.optionLine);

    this.hint = hintAffordance({
      ctx,
      client,
      item: props.item,
      activity: props.activity,
      hints: props.hints,
    });
    this.add(this.hint.view);

    // The advancement cue (G10): a quiz AUTO-advances on answer (submitting wakes the agent), so the
    // cue names the submit action and keeps "[tab] message tutor" discoverable while it holds focus.
    this.statusLine = new TextRenderable(ctx, {
      content: cueLine("[enter] submit  [h] hint  [r] reveal"),
    });
    this.add(this.statusLine);

    // Warm-resume restore: re-seed the in-progress selection a half-answered quiz had, then
    // re-render the options so it comes back exactly as the learner left it. Out-of-range indices
    // are ignored (the quiz stays at its default), never a crash.
    if (props.restore) {
      if (
        props.mode.format === "mcq" &&
        props.restore.selected !== undefined &&
        props.restore.selected >= 0 &&
        props.restore.selected < props.mode.options.length
      ) {
        this.selected = props.restore.selected;
      }
      if (props.mode.format === "short" && props.restore.typed !== undefined) {
        this.typed = props.restore.typed;
      }
      this.optionLine.content = this.renderOptions();
    }

    this.onKeyDown = (k) => this.handleKey(k);
  }

  private renderOptions(): StyledText {
    if (this.props.mode.format === "short") {
      const cursor = this.submitted ? "" : "▏";
      return {
        chunks: [fg(theme.accent)("> "), fg(theme.text)(this.typed + cursor)],
      } as StyledText;
    }
    const chunks = this.props.mode.options.flatMap((opt, i) => {
      const marker = i === this.selected ? "● " : "○ ";
      const style = i === this.selected ? fg(theme.accent) : dim;
      return [style(`${marker}${opt}`), fg(theme.text)("\n")];
    });
    return { chunks } as StyledText;
  }

  private handleKey(k: KeyEvent): void {
    if (this.busy) return;
    // Short-answer self-grade window: the text is submitted and the answer revealed; the learner
    // taps their own verdict on the two-button scale (plans/08 self-asserted → again / good). This
    // is the only grade a free-text answer ever gets in v0.1, and it is the learner's, not ours.
    if (this.awaitingSelfGrade) {
      if (k.name === "1") void this.selfGrade("again");
      else if (k.name === "2") void this.selfGrade("good");
      return;
    }
    if (this.submitted) {
      // After submission, reveal remains live AND — once an attempt is recorded (an MCQ submit, or the
      // short-answer self-grade; NOT the reveal-pending awaitingSelfGrade window above, handled before
      // this) — [n] advances the lesson once (latched). Rapid repeats here are otherwise inert.
      if (k.name === "r") void this.run(() => this.reveal());
      else if (k.name === "n" && !this.awaitingSelfGrade && !this.continued) {
        this.continued = true;
        this.onContinue?.();
      }
      return;
    }
    if (this.props.mode.format === "mcq") {
      if (k.name === "up") {
        this.selected =
          (this.selected - 1 + this.props.mode.options.length) % this.props.mode.options.length;
        this.optionLine.content = this.renderOptions();
        return;
      }
      if (k.name === "down") {
        this.selected = (this.selected + 1) % this.props.mode.options.length;
        this.optionLine.content = this.renderOptions();
        return;
      }
    } else if (k.name.length === 1 && !k.ctrl && !k.meta) {
      this.typed += k.name;
      this.optionLine.content = this.renderOptions();
      return;
    } else if (k.name === "backspace") {
      this.typed = this.typed.slice(0, -1);
      this.optionLine.content = this.renderOptions();
      return;
    }
    if (k.name === "h") {
      this.hintsUsed += 1;
      void this.run(() => this.hint.request());
      return;
    }
    if (k.name === "r") {
      void this.run(() => this.reveal());
      return;
    }
    if (k.name === "return") void this.run(() => this.submit());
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

  // MCQ: exactly one attempt Signal per submit. Short-answer: NO attempt is recorded here — free
  // text is not mechanically gradeable (plans/08, ADR-0012), so we reveal the model answer and
  // hand the grade to the learner via `selfGrade`. `submitted`/`awaitingSelfGrade` latch the
  // action so rapid repeated Enter fires the call once.
  private async submit(): Promise<void> {
    const m = this.props.mode;
    if (m.format === "short") {
      this.submitted = true;
      this.awaitingSelfGrade = true;
      this.statusLine.content = {
        chunks: [
          fg(theme.accent)("answer: "),
          fg(theme.text)("(see explanation)  "),
          // The self-grade window is still a focused waiting state, so the footer keeps the shared
          // cueLine shape — the "[tab] message tutor" affordance never drops mid-widget.
          ...cueLine("self-grade: [1] missed it  [2] got it").chunks,
        ],
      } as StyledText;
      return;
    }
    await this.client.call({
      method: "record",
      params: {
        signal: {
          kind: "attempted",
          item: this.props.item,
          activity: this.props.activity,
          response: m.options[this.selected],
          outcome: { adapter: "deterministic", correct: this.selected === m.answerIndex },
          hintsUsed: this.hintsUsed,
          context: this.props.context,
        },
        session: undefined,
      },
    });
    this.submitted = true;
    const correct = this.selected === m.answerIndex;
    this.statusLine.content = {
      chunks: [
        correct ? fg(theme.correct)("✓ correct") : fg(theme.wrong)("✗ not quite"),
        dim("   [r] reveal   "),
        ...doneCue().chunks,
      ],
    } as StyledText;
    // An MCQ attempt is recorded — fire the completion edge so the host raises the "[n] next part" hint.
    this.onComplete?.();
  }

  // Short-answer self-grade: the learner's own verdict on the two-button scale becomes the
  // self-asserted outcome (plans/08), carrying the typed text as the response. This is the honest
  // grade for free text — the widget never decides it.
  private async selfGrade(selfGrade: "again" | "good"): Promise<void> {
    await this.run(async () => {
      this.awaitingSelfGrade = false;
      await this.client.call({
        method: "record",
        params: {
          signal: {
            kind: "attempted",
            item: this.props.item,
            activity: this.props.activity,
            response: this.typed,
            outcome: { adapter: "self_asserted", selfGrade },
            hintsUsed: this.hintsUsed,
            context: this.props.context,
          },
          session: undefined,
        },
      });
      this.statusLine.content = {
        chunks: [fg(theme.muted)(`graded: ${selfGrade}   `), ...doneCue().chunks],
      } as StyledText;
      // The short-answer attempt is recorded (the self-grade, NOT the earlier submit) — fire the
      // completion edge so the host raises the "[n] next part" hint.
      this.onComplete?.();
    });
  }

  // Reveal asks Dispatch; the Registrar refuses if there is no prior attempt and the Refusal
  // reason is rendered verbatim (CONTEXT: a Refusal steers, it is not an error). Runs inside
  // `run`, which owns the busy latch and surfaces any thrown failure.
  private async reveal(): Promise<void> {
    const res = (await this.client.call({ method: "mayReveal", params: { item: this.props.item } }))
      .result;
    if (res.outcome === "refusal") {
      this.statusLine.content = { chunks: [fg(theme.muted)(res.refusal.reason)] } as StyledText;
      return;
    }
    // An internal error is a real failure, not a Refusal — surface it, never reveal on it.
    if (res.outcome === "error") {
      this.statusLine.content = {
        chunks: [fg(theme.wrong)(`reveal failed: ${res.error.message}`)],
      } as StyledText;
      return;
    }
    await this.client.call({
      method: "record",
      params: {
        signal: { kind: "revealed", item: this.props.item, learnerInitiated: true },
        session: undefined,
      },
    });
    const answer =
      this.props.mode.format === "mcq"
        ? (this.props.mode.options[this.props.mode.answerIndex] ?? "")
        : "(see explanation)";
    this.statusLine.content = {
      chunks: [
        fg(theme.accent)("answer: "),
        fg(theme.text)(answer),
        fg(theme.text)("   "),
        ...doneCue().chunks,
      ],
    } as StyledText;
  }
}

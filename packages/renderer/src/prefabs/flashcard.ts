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

// Flashcard Prefab: front shown, the learner recalls, then flips ([space]/[enter]) to check
// against the back and self-grades (again/hard/good/easy). Self-grading is the self-asserted
// Grader adapter (CONTEXT: Grader) — the learner's own verdict becomes the attempt outcome;
// the Registrar maps it to FSRS. [h] escalates the pre-authored hint ladder, [r] asks to
// reveal (gated server-side: reveal-before-attempt is Refused and rendered verbatim).

export type FlashcardProps = {
  item: string;
  activity: string;
  front: string;
  back: string;
  context: AttemptContext;
  hints: HintLadder;
};

const GRADES = ["again", "hard", "good", "easy"] as const;

export const flashcardPrefab: PrefabDef<FlashcardProps> = {
  manifest: prefabManifest({
    name: "flashcard",
    description: "A two-sided recall card: a prompt to recall, then its answer to self-grade.",
    propsSchema: {
      type: "object",
      properties: { item: { type: "string" }, front: { type: "string" }, back: { type: "string" } },
      required: ["item", "front", "back"],
    },
    events: [
      { name: "attempted", payloadSchema: { type: "object" } },
      { name: "hint_taken", payloadSchema: { type: "object" } },
      { name: "revealed", payloadSchema: { type: "object" } },
    ],
  }),
  mount({ ctx, props, client, onContinue, onComplete }) {
    return new FlashcardRenderable(ctx, props, client, onContinue, onComplete);
  },
};

class FlashcardRenderable extends BoxRenderable {
  private flipped = false;
  private graded = false;
  private hintsUsed = 0;
  private busy = false;
  // The forward affordance latch (felt-stuck core): fired once so a double-[n] in the done state advances
  // the lesson once. onComplete is edge-fired inline at the graded transition (one call site).
  private continued = false;
  private readonly faceLine: TextRenderable;
  private readonly statusLine: TextRenderable;
  private readonly hint;

  constructor(
    ctx: RenderContext,
    private readonly props: FlashcardProps,
    private readonly client: DispatchClient,
    // The explicit-continue wake (felt-stuck core): once the card is graded the learner presses [n] to
    // advance, emitting a widget_continue so the agent mounts the next rung. Absent on a non-live mount.
    private readonly onContinue?: () => void,
    // The completion edge: fired once when the card grades, so the host raises the "[n] next part" hint.
    private readonly onComplete?: () => void,
  ) {
    super(ctx, {
      id: `flashcard-${props.item}`,
      border: true,
      borderColor: theme.border,
      title: "flashcard",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
      focusedBorderColor: theme.accent,
    });
    this.faceLine = new TextRenderable(ctx, { wrapMode: "word", content: this.renderFace() });
    this.add(this.faceLine);
    this.hint = hintAffordance({
      ctx,
      client,
      item: props.item,
      activity: props.activity,
      hints: props.hints,
    });
    this.add(this.hint.view);
    this.statusLine = new TextRenderable(ctx, { content: this.renderStatus() });
    this.add(this.statusLine);
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private renderFace(): StyledText {
    if (!this.flipped) {
      return { chunks: [bold(fg(theme.text)(this.props.front))] } as StyledText;
    }
    return {
      chunks: [
        dim(this.props.front),
        fg(theme.text)("\n"),
        fg(theme.accent)("→ "),
        fg(theme.text)(this.props.back),
      ],
    } as StyledText;
  }

  private renderStatus(): StyledText {
    // Done: offer the forward affordance ("[n] next part   [tab] message tutor") so the learner is never
    // stranded after grading — the same cue every graded widget's terminal state shows.
    if (this.graded) return doneCue();
    if (!this.flipped) {
      // The advancement cue (G10): a flashcard auto-advances on grading; the front state names the flip
      // action and keeps "[tab] message tutor" discoverable while the card holds focus.
      return cueLine("[space] flip  [h] hint  [r] reveal");
    }
    // Flipped, ungraded: the grade keys — still through cueLine so "[tab] message tutor" stays
    // discoverable in this state too (it is the same footer, just a different action verb).
    return cueLine("grade: [1] again  [2] hard  [3] good  [4] easy");
  }

  private handleKey(k: KeyEvent): void {
    // Once graded, the only affordance is [n] next part — advance the lesson once (latched).
    if (this.graded) {
      if (k.name === "n" && !this.continued) {
        this.continued = true;
        this.onContinue?.();
      }
      return;
    }
    if (this.busy) return;
    if (!this.flipped) {
      if (k.name === "space" || k.name === "return") {
        this.flipped = true;
        this.faceLine.content = this.renderFace();
        this.statusLine.content = this.renderStatus();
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
      return;
    }
    const grade = { "1": "again", "2": "hard", "3": "good", "4": "easy" }[k.name];
    if (grade) void this.run(() => this.grade(grade as (typeof GRADES)[number]));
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

  // Self-grading submits exactly one self-asserted attempt; `graded`/`busy` latch it so a
  // double-press of the same grade key fires the Signal once. Runs inside `run` (busy + failure).
  private async grade(selfGrade: (typeof GRADES)[number]): Promise<void> {
    await this.client.call({
      method: "record",
      params: {
        signal: {
          kind: "attempted",
          item: this.props.item,
          activity: this.props.activity,
          response: selfGrade,
          outcome: { adapter: "self_asserted", selfGrade },
          hintsUsed: this.hintsUsed,
          context: this.props.context,
        },
        session: undefined,
      },
    });
    this.graded = true;
    this.statusLine.content = {
      chunks: [fg(theme.correct)(`graded: ${selfGrade}   `), ...doneCue().chunks],
    } as StyledText;
    // The card graded — fire the completion edge so the host raises the "[n] next part" hint.
    this.onComplete?.();
  }

  // Runs inside `run`, which owns the busy latch and surfaces any thrown failure.
  private async reveal(): Promise<void> {
    const res = (await this.client.call({ method: "mayReveal", params: { item: this.props.item } }))
      .result;
    if (res.outcome === "refusal") {
      this.statusLine.content = { chunks: [fg(theme.muted)(res.refusal.reason)] } as StyledText;
      return;
    }
    // An internal error is a real failure, not a Refusal — surface it, never flip on it.
    if (res.outcome === "error") {
      this.statusLine.content = {
        chunks: [fg(theme.wrong)(`reveal failed: ${res.error.message}`)],
      } as StyledText;
      return;
    }
    this.flipped = true;
    this.faceLine.content = this.renderFace();
    await this.client.call({
      method: "record",
      params: {
        signal: { kind: "revealed", item: this.props.item, learnerInitiated: true },
        session: undefined,
      },
    });
  }
}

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
import type { DispatchClient } from "../client";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";
import { cueLine, doneCue } from "./cue";
import { runGuarded } from "./run-guarded";

// Explain-back Prefab (G-2; live-session loop design §3). When the judge graded an explain-back
// below its confidence floor it DEFERS to the learner: the judge's notes (its rationale, plus any
// misconceptions it flagged) are shown beside a two-button self-grade, and the learner's own verdict
// becomes the attempt outcome through `judgeSelfGrade`. The widget decides no pedagogy — it shows
// the deferred row's notes and reports the learner's choice; the daemon (conductor) records the
// self_asserted attempt and logs the judge's rationale. Reuses the flashcard self-grade affordance
// pattern (two-button "missed it / got it" → again / good, plans/08 self-asserted mapping) and the
// hint.ts conventions for the depth/status line.

export type ExplainBackProps = {
  // The deferred-judge row id the self-grade resolves (the daemon's judge_deferred row, ADR-0020).
  verdictId: number;
  // The explain-back prompt the learner answered.
  prompt: string;
  // The learner's own explanation, echoed back so they grade against what they said.
  response: string;
  // The judge's rationale for deferring — plain English, shown verbatim.
  notes: string;
  // The misconceptions the judge flagged, if any. Listed under the notes; empty renders nothing.
  misconceptions: string[];
};

// "Missed it" → again, "Got it" → good — the same two-button self-asserted scale the quiz's
// short-answer path uses (plans/08). The judge's deferral means the learner is the grader here.
const GRADES = { missed: "again", got: "good" } as const;

export const explainBackPrefab: PrefabDef<ExplainBackProps> = {
  manifest: prefabManifest({
    name: "explain-back",
    description: "A self-grade card showing the judge's notes on an explain-back it deferred.",
    propsSchema: {
      type: "object",
      properties: {
        verdictId: { type: "number" },
        prompt: { type: "string" },
        response: { type: "string" },
        notes: { type: "string" },
        misconceptions: { type: "array", items: { type: "string" } },
      },
      required: ["verdictId", "prompt", "response", "notes", "misconceptions"],
    },
    events: [{ name: "attempted", payloadSchema: { type: "object" } }],
  }),
  mount({ ctx, props, client, onContinue, onComplete }) {
    return new ExplainBackRenderable(ctx, props, client, onContinue, onComplete);
  },
};

class ExplainBackRenderable extends BoxRenderable {
  private graded = false;
  private busy = false;
  // The forward affordance latch (felt-stuck core): fired once so a double-[n] in the done state advances
  // the lesson once. onComplete is edge-fired inline at the graded transition (one call site).
  private continued = false;
  private readonly statusLine: TextRenderable;

  constructor(
    ctx: RenderContext,
    private readonly props: ExplainBackProps,
    private readonly client: DispatchClient,
    // The explicit-continue wake (felt-stuck core): once the self-grade is in the learner presses [n] to
    // advance, emitting a widget_continue so the agent moves on. Absent on a non-live mount.
    private readonly onContinue?: () => void,
    // The completion edge: fired once when the self-grade records, so the host raises the "[n] next part" hint.
    private readonly onComplete?: () => void,
  ) {
    super(ctx, {
      id: `explain-back-${props.verdictId}`,
      border: true,
      borderColor: theme.border,
      title: "explain back",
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
    this.add(
      new TextRenderable(ctx, {
        wrapMode: "word",
        content: {
          chunks: [fg(theme.muted)("you said: "), fg(theme.text)(props.response)],
        } as StyledText,
      }),
    );
    this.add(
      new TextRenderable(ctx, {
        wrapMode: "word",
        content: {
          chunks: [fg(theme.accent)("judge: "), fg(theme.text)(props.notes)],
        } as StyledText,
      }),
    );
    if (props.misconceptions.length > 0) {
      const chunks: TextChunk[] = [
        dim("misconceptions: "),
        fg(theme.wrong)(props.misconceptions.join(", ")),
      ];
      this.add(new TextRenderable(ctx, { wrapMode: "word", content: { chunks } as StyledText }));
    }
    // The advancement cue (G10): the self-grade action, with "[tab] message tutor" kept discoverable
    // while the widget holds focus — the same footer shape every interactive prefab shows.
    this.statusLine = new TextRenderable(ctx, {
      content: cueLine("self-grade: [1] missed it  [2] got it"),
    });
    this.add(this.statusLine);
    this.onKeyDown = (k) => this.handleKey(k);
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
    if (k.name === "1") void this.run(() => this.grade(GRADES.missed));
    else if (k.name === "2") void this.run(() => this.grade(GRADES.got));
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

  // Exactly one self-grade per card: `graded`/`busy` latch it so a double-press fires once. The
  // daemon (conductor) resolves the deferred row, records the self_asserted attempt, and logs the
  // judge's rationale; a Refusal (row already resolved, or not yet judged) is rendered verbatim.
  private async grade(selfGrade: (typeof GRADES)[keyof typeof GRADES]): Promise<void> {
    const res = (
      await this.client.call({
        method: "judgeSelfGrade",
        params: { id: this.props.verdictId, selfGrade },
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
    this.graded = true;
    this.statusLine.content = {
      chunks: [fg(theme.correct)(`graded: ${selfGrade}   `), ...doneCue().chunks],
    } as StyledText;
    // The self-grade recorded — fire the completion edge so the host raises the "[n] next part" hint.
    this.onComplete?.();
  }
}

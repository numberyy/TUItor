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
  mount({ ctx, props, client }) {
    return new ExplainBackRenderable(ctx, props, client);
  },
};

class ExplainBackRenderable extends BoxRenderable {
  private graded = false;
  private busy = false;
  private readonly statusLine: TextRenderable;

  constructor(
    ctx: RenderContext,
    private readonly props: ExplainBackProps,
    private readonly client: DispatchClient,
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
    this.statusLine = new TextRenderable(ctx, {
      content: { chunks: [dim("self-grade: [1] missed it  [2] got it")] } as StyledText,
    });
    this.add(this.statusLine);
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private handleKey(k: KeyEvent): void {
    if (this.busy || this.graded) return;
    if (k.name === "1") void this.run(() => this.grade(GRADES.missed));
    else if (k.name === "2") void this.run(() => this.grade(GRADES.got));
  }

  // Run one async action with the busy latch and a loud failure surface. `busy` is set before the
  // await and always cleared in `finally`, so a rejected Dispatch call can never wedge the widget;
  // the rejection is shown on the status line, never swallowed by the `void` at the call site.
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await action();
    } catch (e) {
      this.statusLine.content = {
        chunks: [fg(theme.wrong)(`action failed: ${(e as Error).message}`)],
      } as StyledText;
    } finally {
      this.busy = false;
    }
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
      chunks: [fg(theme.correct)(`graded: ${selfGrade}`)],
    } as StyledText;
  }
}

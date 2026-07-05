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

// Exit-ticket Prefab (CONTEXT: exit ticket — the closing bookend to the cold-resume recap
// quiz). A one-minute retrieval card at session close, over the Items just learned. This is
// the framing card: it lists the ticketed Items (each Item's own quiz/flashcard Prefab does
// the answering) and, when the learner finishes ([enter]), reports `exit_ticket_completed`
// to the Registrar. The card decides nothing — it bookends the session.

export type ExitTicketProps = { session: string; items: { item: string; prompt: string }[] };

export const exitTicketPrefab: PrefabDef<ExitTicketProps> = {
  manifest: prefabManifest({
    name: "exit-ticket",
    description: "A short closing quiz over what was just learned this session.",
    propsSchema: {
      type: "object",
      properties: { session: { type: "string" } },
      required: ["session", "items"],
    },
    events: [{ name: "exit_ticket_completed", payloadSchema: { type: "object" } }],
  }),
  mount({ ctx, props, client, onContinue, onComplete }) {
    return new ExitTicketRenderable(ctx, props, client, onContinue, onComplete);
  },
};

class ExitTicketRenderable extends BoxRenderable {
  private done = false;
  private busy = false;
  // The forward affordance latch (felt-stuck core): fired once so a double-[n] in the done state advances
  // the lesson once. onComplete is edge-fired inline at the finish transition (one call site).
  private continued = false;
  private readonly statusLine: TextRenderable;

  constructor(
    ctx: RenderContext,
    private readonly props: ExitTicketProps,
    private readonly client: DispatchClient,
    // The explicit-continue wake (felt-stuck core): once the ticket is finished the learner presses [n] to
    // advance, emitting a widget_continue so the agent moves on. Absent on a non-live mount.
    private readonly onContinue?: () => void,
    // The completion edge: fired once when the ticket finishes, so the host raises the "[n] next part" hint.
    private readonly onComplete?: () => void,
  ) {
    super(ctx, {
      id: "exit-ticket",
      border: true,
      borderColor: theme.border,
      title: "exit ticket",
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
        content: {
          chunks: [bold(fg(theme.text)("One minute on what you just learned:"))],
        } as StyledText,
      }),
    );
    for (const it of props.items) {
      const chunks: TextChunk[] = [dim("• "), fg(theme.text)(it.prompt)];
      this.add(new TextRenderable(ctx, { wrapMode: "word", content: { chunks } as StyledText }));
    }
    // The advancement cue (G10): the finish action, with "[tab] message tutor" kept discoverable while
    // the ticket holds focus — the same footer shape every interactive prefab shows.
    this.statusLine = new TextRenderable(ctx, {
      content: cueLine("[enter] finish"),
    });
    this.add(this.statusLine);
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private handleKey(k: KeyEvent): void {
    // Once finished, the only affordance is [n] next part — advance the lesson once (latched).
    if (this.done) {
      if (k.name === "n" && !this.continued) {
        this.continued = true;
        this.onContinue?.();
      }
      return;
    }
    if (this.busy) return;
    if (k.name === "return") void this.run(() => this.finish());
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

  // Runs inside `run` (busy latch + loud failure surface).
  private async finish(): Promise<void> {
    await this.client.call({
      method: "record",
      params: {
        signal: {
          kind: "exit_ticket_completed",
          session: this.props.session,
          items: this.props.items.map((i) => i.item),
        },
        session: undefined,
      },
    });
    this.done = true;
    this.statusLine.content = {
      chunks: [fg(theme.correct)("done — see you next time   "), ...doneCue().chunks],
    } as StyledText;
    // The ticket finished — fire the completion edge so the host raises the "[n] next part" hint.
    this.onComplete?.();
  }
}

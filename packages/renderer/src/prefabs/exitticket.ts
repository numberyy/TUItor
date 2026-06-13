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
  mount({ ctx, props, client }) {
    return new ExitTicketRenderable(ctx, props, client);
  },
};

class ExitTicketRenderable extends BoxRenderable {
  private done = false;
  private busy = false;
  private readonly statusLine: TextRenderable;

  constructor(
    ctx: RenderContext,
    private readonly props: ExitTicketProps,
    private readonly client: DispatchClient,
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
    this.statusLine = new TextRenderable(ctx, {
      content: { chunks: [dim("[enter] finish")] } as StyledText,
    });
    this.add(this.statusLine);
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private handleKey(k: KeyEvent): void {
    if (this.busy || this.done) return;
    if (k.name === "return") void this.run(() => this.finish());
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
      chunks: [fg(theme.correct)("done — see you next time")],
    } as StyledText;
  }
}

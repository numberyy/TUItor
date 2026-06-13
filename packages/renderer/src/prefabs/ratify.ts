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
import type { DispatchClient } from "../client";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";

// Ratify card Prefab (CONTEXT: ratify-before-schedule). At an Activity boundary the learner
// gives each proposed Item a verdict: keep / edit / drop. The verdict is an `item_ratified`
// Signal; the Registrar is the one that turns keep/edit into a schedulable Item and lets a
// drop stay an unschedulable proposal forever. The widget decides nothing — it shows the
// proposal and reports the human's choice. Edit in v0.1 is a marked verdict carrying a short
// diff string (the inline editor is v0.2); the consent point is what matters here.

export type RatifyProps = {
  item: string;
  prompt: string;
  // A one-line preview of what would be scheduled (the body summary).
  preview: string;
};

export const ratifyPrefab: PrefabDef<RatifyProps> = {
  manifest: prefabManifest({
    name: "ratify",
    description: "A keep/edit/drop card for one proposed review item at an activity boundary.",
    propsSchema: {
      type: "object",
      properties: { item: { type: "string" }, prompt: { type: "string" } },
      required: ["item", "prompt"],
    },
    events: [{ name: "item_ratified", payloadSchema: { type: "object" } }],
  }),
  mount({ ctx, props, client }) {
    return new RatifyRenderable(ctx, props, client);
  },
};

class RatifyRenderable extends BoxRenderable {
  private decided = false;
  private busy = false;
  private readonly statusLine: TextRenderable;

  constructor(
    ctx: RenderContext,
    private readonly props: RatifyProps,
    private readonly client: DispatchClient,
  ) {
    super(ctx, {
      id: `ratify-${props.item}`,
      border: true,
      borderColor: theme.border,
      title: "ratify",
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
        content: { chunks: [dim(props.preview)] } as StyledText,
      }),
    );
    this.statusLine = new TextRenderable(ctx, {
      content: { chunks: [dim("[k] keep  [e] edit  [d] drop")] } as StyledText,
    });
    this.add(this.statusLine);
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private handleKey(k: KeyEvent): void {
    if (this.busy || this.decided) return;
    if (k.name === "k") void this.run(() => this.decide({ verdict: "kept" }));
    else if (k.name === "d") void this.run(() => this.decide({ verdict: "dropped" }));
    else if (k.name === "e")
      void this.run(() => this.decide({ verdict: "edited", diff: "(edited)" }));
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

  // Exactly one verdict Signal per card: `decided`/`busy` latch the choice so rapid repeats
  // do not double-ratify. Runs inside `run` (busy + failure surface).
  private async decide(
    decision: { verdict: "kept" } | { verdict: "dropped" } | { verdict: "edited"; diff: string },
  ): Promise<void> {
    await this.client.call({
      method: "record",
      params: {
        signal: { kind: "item_ratified", item: this.props.item, decision },
        session: undefined,
      },
    });
    this.decided = true;
    this.statusLine.content = {
      chunks: [fg(theme.correct)(`${decision.verdict}`)],
    } as StyledText;
  }
}

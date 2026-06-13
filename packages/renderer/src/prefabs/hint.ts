import {
  BoxRenderable,
  dim,
  fg,
  type RenderContext,
  type StyledText,
  TextRenderable,
} from "@opentui/core";
import type { HintLadder } from "@tuitor/schemas";
import type { DispatchClient } from "../client";
import { theme } from "../theme";

// The hint affordance shared by quiz and flashcard. The Item ships its hint ladder
// pre-authored (levels 1–3, CONTEXT: every review-eligible Item ships its hints) so the
// text is local and instant; but *which* level is permitted next is server-side escalation
// state owned by the Registrar (ADR-0005). So pressing the hint key asks Dispatch
// `nextHintLevel`, and only on an `ok` reply do we reveal that level's stored text — and
// then report the delivery with a `hint_taken` Signal. A Refusal (ladder exhausted) is
// rendered as the Registrar's reason, never a crash. The dedicated hint-stack widget is
// v0.2; this is the plain affordance (roadmap 01).

export type HintAffordance = {
  view: BoxRenderable;
  // Driven by the host Prefab's key handler when the hint key is pressed.
  request(): Promise<void>;
};

export function hintAffordance(args: {
  ctx: RenderContext;
  client: DispatchClient;
  item: string;
  activity: string;
  hints: HintLadder;
}): HintAffordance {
  const { ctx, client, item, activity, hints } = args;
  const view = new BoxRenderable(ctx, {
    id: `hint-${item}`,
    flexDirection: "column",
    width: "100%",
  });
  const prompt = new TextRenderable(ctx, {
    content: { chunks: [dim("[h] hint")] } as StyledText,
  });
  view.add(prompt);

  // Each delivered level appends a line; the lines stay visible (escalating depth, plans/03
  // §2). `shown` guards against a double-fire delivering the same level twice.
  const shown = new Set<number>();

  async function request(): Promise<void> {
    const res = (await client.call({ method: "nextHintLevel", params: { item } })).result;
    if (res.outcome === "refusal") {
      if (!view.getRenderable("hint-exhausted")) {
        view.add(
          new TextRenderable(ctx, {
            id: "hint-exhausted",
            content: { chunks: [fg(theme.muted)(res.refusal.reason)] } as StyledText,
          }),
        );
      }
      return;
    }
    // An internal error is a real failure, not pedagogy — surface it, never deliver a hint on it.
    if (res.outcome === "error") {
      if (!view.getRenderable("hint-error")) {
        view.add(
          new TextRenderable(ctx, {
            id: "hint-error",
            content: {
              chunks: [fg(theme.wrong)(`hint failed: ${res.error.message}`)],
            } as StyledText,
          }),
        );
      }
      return;
    }
    const level = res.value as number;
    if (shown.has(level)) return;
    shown.add(level);
    const text = hints.find((h) => h.level === level)?.text ?? "";
    view.add(
      new TextRenderable(ctx, {
        id: `hint-level-${level}`,
        wrapMode: "word",
        content: {
          chunks: [fg(theme.accent)(`hint ${level}: `), fg(theme.text)(text)],
        } as StyledText,
      }),
    );
    // The delivery fact (server escalation already advanced by nextHintLevel).
    await client.call({
      method: "record",
      params: { signal: { kind: "hint_taken", item, activity, level }, session: undefined },
    });
  }

  return { view, request };
}

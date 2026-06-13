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

// The hint-stack affordance shared by quiz and flashcard (v0.2 polish; v0.1 cut list). The Item
// ships its hint ladder pre-authored (levels 1–3, CONTEXT: every review-eligible Item ships its
// hints) so the text is local and instant; but *which* level is permitted next is server-side
// escalation state owned by the Registrar (ADR-0005). So pressing the hint key asks Dispatch
// `nextHintLevel`, and only on an `ok` reply do we reveal that level's stored text — and then
// report the delivery with a `hint_taken` Signal. A Refusal (ladder exhausted) is rendered as the
// Registrar's reason, never a crash.
//
// v0.2 makes the affordance an ESCALATING STACK: the header shows visible depth ("hints 2/3" — how
// deep the learner has gone into the ladder), each delivered level stacks below it as a numbered
// rung, and a "just tell me" reveal affordance is offered. Reveal is gated server-side
// (reveal-before-attempt is Refused), so the affordance offers it always and the Registrar enforces
// the predict-then-reveal rule — the depth the learner is willing to reach is the pedagogy signal.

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
  // The ladder's full depth (how many rungs exist) — the denominator in the visible "k/N" depth.
  const ladderDepth = hints.length;
  const view = new BoxRenderable(ctx, {
    id: `hint-${item}`,
    flexDirection: "column",
    width: "100%",
  });
  // The stack header: a depth meter the learner reads at a glance. Starts at 0/N (no rung taken);
  // updates as levels stack. The "just tell me" reveal affordance sits on the same prompt line so
  // the escalation ladder and its escape hatch read together (reveal stays [r], host-handled and
  // server-gated). Kept on one updatable line so the depth meter is a pure function of `shown`.
  const prompt = new TextRenderable(ctx, { content: headerText(0, ladderDepth) });
  view.add(prompt);

  // Each delivered level appends a rung; the rungs stay visible (escalating depth, plans/03 §2).
  // `shown` guards against a double-fire delivering the same level twice and drives the depth meter.
  const shown = new Set<number>();

  function refreshHeader(): void {
    prompt.content = headerText(shown.size, ladderDepth);
  }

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
    refreshHeader();
    const text = hints.find((h) => h.level === level)?.text ?? "";
    view.add(
      new TextRenderable(ctx, {
        id: `hint-level-${level}`,
        wrapMode: "word",
        content: {
          // The rung shows its position in the stack ("▸ 2/3") so the escalation depth is legible
          // even after scrollback — the stack is the widget, not just a flat list.
          chunks: [fg(theme.accent)(`▸ ${level}/${ladderDepth} `), fg(theme.text)(text)],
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

// The depth-meter header: "hints k/N  [h] deeper  [r] just tell me". The k/N is the visible stack
// depth (rungs taken vs the ladder's size); "just tell me" is the reveal escape hatch (host-bound
// to [r], server-gated post-attempt). At depth N the "deeper" hint drops (the ladder is exhausted).
function headerText(depth: number, ladderDepth: number): StyledText {
  const deeper = depth < ladderDepth ? "  [h] deeper" : "";
  return {
    chunks: [fg(theme.accent)(`hints ${depth}/${ladderDepth}`), dim(`${deeper}  [r] just tell me`)],
  } as StyledText;
}

import {
  BoxRenderable,
  fg,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import { theme } from "./theme";

// The status bar pinned under the composer: the key hints, the due cards (review) and the session's
// tokens (lesson). Display only.

// The session token/cost meter. costUsd is undefined until an adapter reports a cost (the scripted
// adapter reports none); shown as tokens only in that case, never a fake $0.
export type UsageMeter = { totalTokens: number; costUsd?: number };
export type StatusBarProps = {
  keys: string;
  reviewDebt?: number;
  usage?: UsageMeter;
};

// Compact a token count: 12345 -> "12.3k", under 1000 stays exact. Deterministic (no locale), so the
// golden frame is stable across machines.
function tokens(n: number): string {
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`;
}

export function statusBar(ctx: RenderContext, props: StatusBarProps): BoxRenderable {
  const root = new BoxRenderable(ctx, {
    id: "status-bar",
    flexDirection: "row",
    width: "100%",
    paddingLeft: 1,
    paddingRight: 1,
    backgroundColor: "#252526",
  });
  const chunks: TextChunk[] = [fg(theme.muted)(props.keys)];
  if (props.reviewDebt !== undefined) {
    chunks.push(fg(theme.muted)("   │ due "), fg(theme.title)(String(props.reviewDebt)));
  }
  if (props.usage) {
    const cost = props.usage.costUsd !== undefined ? `  $${props.usage.costUsd.toFixed(2)}` : "";
    chunks.push(
      fg(theme.muted)("   │ "),
      fg(theme.text)(`▸ ${tokens(props.usage.totalTokens)} tok${cost}`),
    );
  }
  root.add(new TextRenderable(ctx, { content: { chunks } as StyledText }));
  return root;
}

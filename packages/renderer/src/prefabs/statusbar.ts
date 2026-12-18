import { BoxRenderable, fg, type StyledText, type TextChunk, TextRenderable } from "@opentui/core";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";

// Status bar Prefab (plans/03 §1: "a thin status bar showing mastery and review debt").
// Pinned, display-only — it reports the Registrar's numbers, it never calls Dispatch. Each
// Concept shows mastery as a coarse bar; an undefined mastery is "unexplored", never zero
// (CONTEXT: a Concept with no evidence shows as unexplored, never as failing). Review debt
// is the count of due cards; a bar with none given (the lesson) shows no due cell.

export type MasteryEntry = { concept: string; mastery: number | undefined };
// The session token/cost meter (v0.2; prerequisites "cost meter", doc 1 §9: a visible per-session
// meter). Optional — review sessions spend nothing, so the meter is absent there. costUsd is
// undefined until an adapter reports a cost (the scripted adapter reports none); shown as tokens
// only in that case, never a fake $0.
export type UsageMeter = { totalTokens: number; costUsd?: number };
// `keys` is a short line of key hints, shown first.
export type StatusBarProps = {
  mastery: MasteryEntry[];
  reviewDebt?: number;
  usage?: UsageMeter;
  keys?: string;
};

// A five-cell coarse bar. Unexplored renders as dim dots so the eye reads "no evidence yet".
function bar(m: number | undefined): TextChunk {
  if (m === undefined) return fg(theme.muted)("·····");
  const filled = Math.max(0, Math.min(5, Math.round(m * 5)));
  const color = m >= 0.8 ? theme.correct : m >= 0.5 ? theme.accent : theme.wrong;
  return fg(color)("█".repeat(filled) + "░".repeat(5 - filled));
}

// Compact a token count: 12345 -> "12.3k", under 1000 stays exact. Deterministic (no locale), so the
// golden frame is stable across machines.
function tokens(n: number): string {
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`;
}

export const statusBarPrefab: PrefabDef<StatusBarProps> = {
  manifest: prefabManifest({
    name: "status-bar",
    description: "A thin bar showing per-concept mastery and the number of reviews due.",
    propsSchema: {
      type: "object",
      properties: { reviewDebt: { type: "number" } },
      required: ["mastery"],
    },
    events: [],
  }),
  mount({ ctx, props }) {
    const root = new BoxRenderable(ctx, {
      id: "status-bar",
      flexDirection: "row",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      backgroundColor: "#252526",
    });
    const chunks: TextChunk[] = props.keys ? [fg(theme.muted)(props.keys)] : [];
    props.mastery.forEach((e, i) => {
      if (i > 0) chunks.push(fg(theme.muted)("  "));
      chunks.push(fg(theme.text)(`${e.concept} `), bar(e.mastery));
    });
    if (props.reviewDebt !== undefined) {
      chunks.push(fg(theme.muted)("   │ due "), fg(theme.title)(String(props.reviewDebt)));
    }
    // The session cost meter, appended after review debt (doc 1 §9: a visible per-session meter). The
    // dollar figure shows only when an adapter reported a cost; otherwise tokens alone (honest, never
    // a fabricated $0). Absent entirely for a session that spends nothing (review).
    if (props.usage) {
      const cost = props.usage.costUsd !== undefined ? `  $${props.usage.costUsd.toFixed(2)}` : "";
      chunks.push(
        fg(theme.muted)("   │ "),
        fg(theme.text)(`▸ ${tokens(props.usage.totalTokens)} tok${cost}`),
      );
    }
    root.add(new TextRenderable(ctx, { content: { chunks } as StyledText }));
    return root;
  },
};

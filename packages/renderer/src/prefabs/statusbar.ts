import { BoxRenderable, fg, type StyledText, type TextChunk, TextRenderable } from "@opentui/core";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";

// Status bar Prefab (plans/03 §1: "a thin status bar showing mastery and review debt").
// Pinned, display-only — it reports the Registrar's numbers, it never calls Dispatch. Each
// Concept shows mastery as a coarse bar; an undefined mastery is "unexplored", never zero
// (CONTEXT: a Concept with no evidence shows as unexplored, never as failing). Review debt
// is the count of due Items.

export type MasteryEntry = { concept: string; mastery: number | undefined };
export type StatusBarProps = { mastery: MasteryEntry[]; reviewDebt: number };

// A five-cell coarse bar. Unexplored renders as dim dots so the eye reads "no evidence yet".
function bar(m: number | undefined): TextChunk {
  if (m === undefined) return fg(theme.muted)("·····");
  const filled = Math.max(0, Math.min(5, Math.round(m * 5)));
  const color = m >= 0.8 ? theme.correct : m >= 0.5 ? theme.accent : theme.wrong;
  return fg(color)("█".repeat(filled) + "░".repeat(5 - filled));
}

export const statusBarPrefab: PrefabDef<StatusBarProps> = {
  manifest: prefabManifest({
    name: "status-bar",
    description: "A thin bar showing per-concept mastery and the number of reviews due.",
    propsSchema: {
      type: "object",
      properties: { reviewDebt: { type: "number" } },
      required: ["mastery", "reviewDebt"],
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
    const chunks: TextChunk[] = [];
    props.mastery.forEach((e, i) => {
      if (i > 0) chunks.push(fg(theme.muted)("  "));
      chunks.push(fg(theme.text)(`${e.concept} `), bar(e.mastery));
    });
    chunks.push(fg(theme.muted)("   │ due "), fg(theme.title)(String(props.reviewDebt)));
    root.add(new TextRenderable(ctx, { content: { chunks } as StyledText }));
    return root;
  },
};

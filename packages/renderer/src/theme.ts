// The theme is the only place a Prefab learns a color. Per plans/03 §1 the surface is
// plain by design (ADR-0004): a few semantic roles, named by intent, never raw colors at
// the call site (mirrors the Scene DSL's "color roles from the theme, not raw colors"
// rule). Fixed hex strings keep golden char frames deterministic — captureCharFrame
// records glyphs, but a stable palette keeps any color-bearing assertion stable too.

export type ThemeRole = "text" | "muted" | "accent" | "correct" | "wrong" | "border" | "title";

export const theme: Record<ThemeRole, string> = {
  text: "#d4d4d4",
  muted: "#808080",
  accent: "#4ec9b0",
  correct: "#6a9955",
  wrong: "#f44747",
  border: "#5a5a5a",
  title: "#9cdcfe",
};

// A 5-cell mastery bar from a mastery in [0,1] — shared by the home dashboard and the open
// learner-model screen. An unexplored item (undefined mastery) shows empty cells and a dash, never a
// fake 0% ("unexplored, never failing", plans/11 §2).
export function masteryBar(m: number | undefined): string {
  if (m === undefined) return "░░░░░   — ";
  const filled = Math.max(0, Math.min(5, Math.round(m * 5)));
  return `${"▓".repeat(filled)}${"░".repeat(5 - filled)} ${Math.round(m * 100)}%`;
}

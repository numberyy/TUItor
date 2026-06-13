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

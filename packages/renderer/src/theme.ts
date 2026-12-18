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

// A 5-cell bar with a percent, from a share in [0,1]: how far a Track's levels are toward the target —
// shared by the home dashboard and the model screen.
export function percentBar(share: number): string {
  const filled = Math.max(0, Math.min(5, Math.round(share * 5)));
  return `${"▓".repeat(filled)}${"░".repeat(5 - filled)} ${Math.round(share * 100)}%`;
}

// The visible window over a scrollable selection list, shared by the home dashboard and the open
// learner-model screen so the math lives once. Given the row total, the selected index, and how many
// rows fit (`visible`), it returns a half-open `[start, end)` slice that always contains `selected`.
// It is a pure function of its inputs (keeps golden char frames deterministic) and scrolls only as the
// cursor reaches an edge — it does not recenter on every move. A short list (total ≤ visible) returns
// the full range, so it renders exactly as before with no window chrome.
export function listWindow(
  total: number,
  selected: number,
  visible: number,
): { start: number; end: number } {
  const cap = Math.max(1, visible); // always show at least one row
  if (total <= cap) return { start: 0, end: total };
  const sel = Math.max(0, Math.min(total - 1, selected));
  // Pure / stateless (no remembered scroll offset, so golden frames stay deterministic): while `sel` is
  // on the first page it moves freely within [0, cap); once it scrolls past, the window pins `sel` to the
  // BOTTOM edge (start = sel - cap + 1, clamped to the last full page). A smoother line-by-line scroll
  // that tracks the cursor's direction would need instance state and break the pure-function contract.
  const start = Math.max(0, Math.min(sel - cap + 1, total - cap));
  return { start, end: start + cap };
}

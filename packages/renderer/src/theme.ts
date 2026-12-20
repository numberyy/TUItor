import {
  type BorderCharacters,
  BorderChars,
  bold,
  fg,
  StyledText,
  type TextChunk,
} from "@opentui/core";

// The theme is the only place the screen learns a color: a few semantic roles, named by intent, never
// raw colors at the call site. The screens paint `bg` themselves, so the text has the same contrast on
// a light terminal and on a dark one.

export type ThemeRole =
  | "bg"
  | "surface"
  | "border"
  | "text"
  | "muted"
  | "accent"
  | "correct"
  | "wrong"
  | "warn";

export const theme: Record<ThemeRole, string> = {
  bg: "#15171c",
  surface: "#20242d",
  border: "#3d4454",
  text: "#dfe3ea",
  muted: "#8d96a8",
  accent: "#8fb0ff",
  correct: "#85cf95",
  wrong: "#f28084",
  warn: "#e8bd6d",
};

// The colors of program code, by the names that opentui's parser gives its parts ("keyword" also covers
// "keyword.function"). A part with no name here has the text color. Green and red stay free: they mean
// right and wrong.
const literal = { fg: "#e0b58a" };
const type = { fg: "#7fcad0" };
export const codeColors: Record<string, { fg: string }> = {
  default: { fg: theme.text },
  comment: { fg: theme.muted },
  keyword: { fg: "#c3a6f2" },
  function: { fg: theme.accent },
  string: literal,
  number: literal,
  boolean: literal,
  constant: literal,
  type,
  constructor: type,
};

// The left bar of a tutor block: a heavy line, so it reads as a mark and not as a frame.
export const BAR: BorderCharacters = { ...BorderChars.single, vertical: "┃" };

export function muted(text: string): StyledText {
  return new StyledText([fg(theme.muted)(text)]);
}

// Text with its `code` spans in the accent color. The backticks stay, dimmed: in a lesson on JavaScript
// they can be the code itself (a template literal).
export function prose(text: string, strong = false, color = theme.text): StyledText {
  return new StyledText(
    text
      .split(/(`)([^`\n]+)(`)/)
      .map((part, i) => {
        const chunk = fg([color, theme.muted, theme.accent, theme.muted][i % 4] as string)(part);
        return strong ? bold(chunk) : chunk;
      })
      .filter((chunk) => chunk.text.length > 0),
  );
}

// `filled` of `total` cells. Thin lines with space above and below, so the bars of a list stay apart;
// the two halves differ in weight too, not only in color.
export function bar(filled: number, total: number, color: string): TextChunk[] {
  const n = Math.max(0, Math.min(total, Math.round(filled)));
  return [fg(color)("━".repeat(n)), fg(theme.border)("─".repeat(total - n))];
}

// A 10-cell bar with a percent, from a share in [0,1]: how far a course's levels are toward the target.
export function shareBar(share: number): TextChunk[] {
  const color = share >= 1 ? theme.correct : theme.accent;
  return [
    ...bar(share * 10, 10, color),
    fg(theme.text)(` ${`${Math.round(share * 100)}%`.padStart(4)}`),
  ];
}

// `text` in exactly `width` cells, cut with an ellipsis if it is longer.
export function fit(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
}

// The key hints at the bottom of a screen: each key, then what it does.
export type KeyHint = [key: string, does: string];

export function keyHints(keys: KeyHint[]): StyledText {
  return new StyledText(
    keys.flatMap(([key, does], i) => [
      fg(theme.text)(`${i === 0 ? "" : "   "}${key}`),
      fg(theme.muted)(` ${does}`),
    ]),
  );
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

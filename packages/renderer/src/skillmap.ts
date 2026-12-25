import {
  BoxRenderable,
  bold,
  fg,
  type RenderContext,
  StyledText,
  TextRenderable,
} from "@opentui/core";
import type { ConceptLevel, TrackState } from "@tuitor/schemas";
import { bar, fit, muted, theme } from "./theme";

// The skill map as rows: each Concept with its Level 0-5. The lesson shows it beside the transcript
// when the window is wide enough, and one line of it above the transcript when it is not; `tuitor
// model` shows the same rows on a page.

// What a question at each Level asks of the learner.
export const LEVEL_SKILL = [
  "",
  "recall it",
  "explain it in your own words",
  "apply it to a new case",
  "find a flaw or connect it",
  "handle edge cases, teach it back",
];

// The cells of a map row that are not its label: the mark, the gap, the bar and the level.
export const ROW_CHROME = 13;

export function labelWidth(concepts: ConceptLevel[], max: number): number {
  return Math.min(max, Math.max(...concepts.map((c) => c.label.length)));
}

export function mapRow(
  c: ConceptLevel,
  width: number,
  targetLevel: number,
  current?: string,
): StyledText {
  // A placement level not yet confirmed shows as "3?"; the bar shows it too, in gray.
  const shown = c.provisional ?? c.level;
  const color =
    c.provisional !== undefined
      ? theme.muted
      : c.level >= targetLevel
        ? theme.correct
        : theme.accent;
  const here = c.id === current;
  const label = fg(theme.text)(fit(c.label, width));
  return new StyledText([
    fg(theme.accent)(here ? "▸ " : "  "),
    here ? bold(label) : label,
    fg(theme.text)("  "),
    ...bar(shown, 5, color),
    fg(color)(c.provisional !== undefined ? ` ${c.provisional}? ` : ` ${c.level}/5`),
  ]);
}

export function phaseText(state: TrackState): string {
  const { phase, targetLevel } = state;
  const target = phase === "start" || phase === "done" ? "" : ` · target level ${targetLevel}`;
  return `${phaseName(state)}${target}`;
}

function phaseName(state: TrackState): string {
  switch (state.phase) {
    case "placement":
      return `Placement test ${state.placement.asked}/${state.placement.length}`;
    case "capstone":
      return "Capstone · optional synthesis";
    case "final":
      return `Final test ${state.final.asked}/${state.final.length}`;
    case "done":
      return "Course complete";
    case "teach":
      return "Teaching";
    case "start":
      return "The tutor plans your course";
  }
}

// The whole map, for the column beside the transcript. `width` is the column's inner width.
export function mapColumn(
  ctx: RenderContext,
  state: TrackState,
  width: number,
  current?: string,
): BoxRenderable {
  const box = new BoxRenderable(ctx, { flexDirection: "column", width: "100%", flexShrink: 0 });
  const line = (content: StyledText, wrap = false) =>
    box.add(
      new TextRenderable(ctx, { wrapMode: wrap ? "word" : "none", flexShrink: 0, width, content }),
    );
  line(new StyledText([bold(fg(theme.text)(state.topic))]), true);
  line(muted(phaseText(state)), true);
  if (state.focusConcept) {
    const focused = state.concepts.find((c) => c.id === state.focusConcept);
    line(
      new StyledText([
        fg(theme.accent)("Focus: "),
        fg(theme.text)(focused?.label ?? state.focusConcept),
      ]),
      true,
    );
  }
  line(muted(""));
  if (state.concepts.length === 0) return box;
  const label = labelWidth(state.concepts, width - ROW_CHROME);
  for (const c of state.concepts) line(mapRow(c, label, state.targetLevel, current));
  if (state.preferences && state.preferences.length > 0) {
    line(muted(""));
    line(muted("Preferences"));
    for (const p of state.preferences.slice(0, 6)) {
      line(new StyledText([fg(theme.accent)("• "), fg(theme.text)(p.rule)]), true);
    }
  }
  return box;
}

// One line for a narrow window: the course and its phase, and the level of the open question's Concept.
export function mapLine(ctx: RenderContext, state: TrackState, current?: string): BoxRenderable {
  const row = headerLine(ctx, state.topic, phaseName(state));
  const now = state.concepts.find((c) => c.id === current);
  if (now !== undefined) {
    row.add(
      new TextRenderable(ctx, {
        flexShrink: 0,
        marginLeft: "auto",
        wrapMode: "none",
        content: mapRow(now, labelWidth([now], 24), state.targetLevel, current),
      }),
    );
  }
  return row;
}

export function headerLine(ctx: RenderContext, title: string, detail: string): BoxRenderable {
  const row = new BoxRenderable(ctx, {
    flexDirection: "row",
    columnGap: 2,
    width: "100%",
    border: ["bottom"],
    borderColor: theme.border,
  });
  row.add(
    new TextRenderable(ctx, {
      flexShrink: 1,
      wrapMode: "none",
      truncate: true,
      content: new StyledText([bold(fg(theme.text)(title))]),
    }),
  );
  row.add(new TextRenderable(ctx, { flexShrink: 0, wrapMode: "none", content: muted(detail) }));
  return row;
}

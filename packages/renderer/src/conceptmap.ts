import {
  BoxRenderable,
  type CliRenderer,
  dim,
  fg,
  type KeyEvent,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { SkillMap } from "@tuitor/schemas";
import { labelWidth, mapRow } from "./lesson";
import { runFullScreenSelect } from "./selection";
import { percentBar, theme } from "./theme";

// `tuitor model [topic]` (spec 12 §6.4): a course's skill map — each Concept's level 0–5 (the same
// rows as the lesson's progress map), the cards due on it, and the misconceptions its answers showed.
// Enter continues the course; q quits. A full-terminal screen, not a Canvas mount: it runs before any
// Session opens, like the home dashboard.

export class ConceptMapRenderable extends BoxRenderable {
  constructor(
    ctx: CliRenderer,
    map: SkillMap,
    private readonly onContinue: () => void,
    private readonly onQuit: () => void,
  ) {
    super(ctx, {
      id: "conceptmap",
      border: true,
      borderColor: theme.border,
      title: `TUItor — what you know: ${map.topic}`,
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
    });
    this.add(new TextRenderable(ctx, { content: body(map) }));
    this.add(
      new TextRenderable(ctx, {
        content: { chunks: [dim("[enter] continue this course   [q] quit")] } as StyledText,
      }),
    );
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private handleKey(k: KeyEvent): void {
    if (k.name === "return") this.onContinue();
    else if (k.name === "q" || k.name === "escape") this.onQuit();
  }
}

function body(map: SkillMap): StyledText {
  const muted = (text: string) => fg(theme.muted)(text);
  if (map.overall === undefined) {
    return {
      chunks: [muted("\nNo skill map yet: the tutor sets the plan on the first turn.\n")],
    } as StyledText;
  }
  const head = map.phase === "done" ? "complete" : `target ${map.targetLevel}`;
  const chunks: TextChunk[] = [muted(`\n${percentBar(map.overall)} · ${head}\n\n`)];
  const width = labelWidth(map.concepts);
  for (const c of map.concepts) {
    chunks.push(...mapRow(c, width).chunks);
    if (c.due > 0) chunks.push(fg(theme.accent)(`  ${c.due} due`));
    chunks.push(fg(theme.text)("\n"));
    for (const m of c.misconceptions) chunks.push(fg(theme.wrong)(`    ⚠ ${m}\n`));
  }
  return { chunks } as StyledText;
}

// Paint the skill map full-screen and resolve true when the learner chose to continue the course
// (enter), false on q/escape/Ctrl-C. The renderer is supplied by the caller (created and destroyed
// there), like runDashboard.
export async function runConceptMap(renderer: CliRenderer, map: SkillMap): Promise<boolean> {
  const chosen = await runFullScreenSelect<true>(
    renderer,
    (finish) =>
      new ConceptMapRenderable(
        renderer,
        map,
        () => finish(true),
        () => finish(undefined),
      ),
  );
  return chosen === true;
}

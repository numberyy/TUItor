import { type CliRenderer, fg, type KeyEvent, StyledText } from "@opentui/core";
import type { SkillMap } from "@tuitor/schemas";
import { Page } from "./page";
import { runFullScreenSelect } from "./selection";
import { LEVEL_SKILL, labelWidth, mapRow, ROW_CHROME } from "./skillmap";
import { muted, shareBar, theme } from "./theme";

// `tuitor model [topic]` (spec 12 §6.4): a course's skill map — each Concept's level 0–5 (the same
// rows as the lesson's map), the cards due on it, the misconceptions its answers showed, and what each
// level means. Enter continues the course; q quits. A full-screen page: it runs before any Session
// opens, like the home screen.

// The cells of the due cards after a row.
const DUE_WIDTH = 8;

export class ConceptMapRenderable extends Page {
  constructor(
    ctx: CliRenderer,
    private readonly map: SkillMap,
    private readonly onContinue: () => void,
    private readonly onQuit: () => void,
  ) {
    super(ctx, "conceptmap", map.topic, [
      ["enter", "continue this course"],
      ["q", "quit"],
    ]);
    this.repaint();
    this.onKeyDown = (k) => this.handleKey(k);
  }

  protected paint(): void {
    const map = this.map;
    if (map.overall === undefined) {
      this.line(muted("No skill map yet: the tutor sets the plan on the first turn."));
      return;
    }
    const head = map.phase === "done" ? "complete" : `of the way to level ${map.targetLevel}`;
    this.line(new StyledText([...shareBar(map.overall), fg(theme.muted)(`  ${head}`)]));
    this.line(muted(""));
    const width = labelWidth(map.concepts, this.contentWidth - ROW_CHROME - DUE_WIDTH);
    for (const c of map.concepts) {
      const due = c.due > 0 ? [fg(theme.warn)(`  ${c.due} due`)] : [];
      this.line(new StyledText([...mapRow(c, width, map.targetLevel).chunks, ...due]));
      for (const m of c.misconceptions) {
        this.line(new StyledText([fg(theme.wrong)(m)]), { indent: 4 });
      }
    }
    this.line(muted(""));
    this.line(muted("Levels"));
    LEVEL_SKILL.forEach((skill, level) => {
      if (level > 0) {
        this.line(new StyledText([fg(theme.text)(`  ${level}`), fg(theme.muted)(`  ${skill}`)]));
      }
    });
  }

  private handleKey(k: KeyEvent): void {
    if (k.name === "return") this.onContinue();
    else if (k.name === "q" || k.name === "escape") this.onQuit();
  }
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

import { type CliRenderer, fg, type KeyEvent, StyledText } from "@opentui/core";
import type { SkillMap } from "@tuitor/schemas";
import { Page } from "./page";
import { runFullScreenSelect } from "./selection";
import { LEVEL_SKILL, labelWidth, mapRow, ROW_CHROME } from "./skillmap";
import { type KeyHint, muted, shareBar, theme } from "./theme";

// `tuitor model [topic]` (spec 12 §6.4): a course's skill map — each Concept's level 0–5 (the same
// rows as the lesson's map), the cards due on it, the misconceptions its answers showed, and what each
// level means. ↑↓ selects a concept to focus (or "All concepts" for default order); Enter continues
// the course; x drops a concept when more than 4 remain (not during final test or once finished); q quits.

// The cells of the due cards after a row.
const DUE_WIDTH = 8;

export type ConceptMapAction =
  { action: "continue"; focusConcept: string | null } | { action: "remove"; concept: string };

export class ConceptMapRenderable extends Page {
  // 0 = "All concepts (auto order)"; 1..N = map.concepts[index - 1].
  private selected: number;

  constructor(
    ctx: CliRenderer,
    private readonly map: SkillMap,
    private readonly onAction: (act: ConceptMapAction) => void,
    private readonly onQuit: () => void,
  ) {
    const editable = map.phase !== "final" && map.phase !== "done" && map.concepts.length > 4;
    const keys: KeyHint[] = [
      ["↑↓", "focus concept"],
      ["enter", "continue"],
      ...(editable ? ([["x", "drop concept"]] as KeyHint[]) : []),
      ["q", "quit"],
    ];
    super(ctx, "conceptmap", map.topic, keys);
    const focusedIdx = map.focusConcept
      ? map.concepts.findIndex((c) => c.id === map.focusConcept)
      : -1;
    this.selected = focusedIdx >= 0 ? focusedIdx + 1 : 0;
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
    const allSelected = this.selected === 0;
    this.line(
      new StyledText([
        fg(theme.accent)(allSelected ? "▸ " : "  "),
        fg(allSelected ? theme.text : theme.muted)("All concepts (auto order)"),
      ]),
    );
    const width = labelWidth(map.concepts, this.contentWidth - ROW_CHROME - DUE_WIDTH);
    map.concepts.forEach((c, idx) => {
      const isSelected = this.selected === idx + 1;
      const due = c.due > 0 ? [fg(theme.warn)(`  ${c.due} due`)] : [];
      const focusedBadge = map.focusConcept === c.id ? [fg(theme.accent)("  [focused]")] : [];
      const row = mapRow(c, width, map.targetLevel, isSelected ? c.id : undefined);
      this.line(new StyledText([...row.chunks, ...due, ...focusedBadge]));
      for (const m of c.misconceptions) {
        this.line(new StyledText([fg(theme.wrong)(m)]), { indent: 4 });
      }
    });
    this.line(muted(""));
    this.line(muted("Levels"));
    LEVEL_SKILL.forEach((skill, level) => {
      if (level > 0) {
        this.line(new StyledText([fg(theme.text)(`  ${level}`), fg(theme.muted)(`  ${skill}`)]));
      }
    });
  }

  private handleKey(k: KeyEvent): void {
    const count = this.map.concepts.length + 1;
    const editable =
      this.map.phase !== "final" && this.map.phase !== "done" && this.map.concepts.length > 4;
    if (k.name === "down" || k.name === "j") {
      this.selected = Math.min(count - 1, this.selected + 1);
      this.repaint();
    } else if (k.name === "up" || k.name === "k") {
      this.selected = Math.max(0, this.selected - 1);
      this.repaint();
    } else if (k.name === "return") {
      const concept =
        this.selected === 0 ? null : (this.map.concepts[this.selected - 1]?.id ?? null);
      this.onAction({ action: "continue", focusConcept: concept });
    } else if (k.name === "x" && this.selected > 0 && editable) {
      const concept = this.map.concepts[this.selected - 1]?.id;
      if (concept) this.onAction({ action: "remove", concept });
    } else if (k.name === "q" || k.name === "escape") {
      this.onQuit();
    }
  }
}

// Paint the skill map full-screen and resolve with the learner's action (continue with optional
// concept focus, or remove a concept), or undefined on q/escape/Ctrl-C.
export async function runConceptMap(
  renderer: CliRenderer,
  map: SkillMap,
): Promise<ConceptMapAction | undefined> {
  return runFullScreenSelect<ConceptMapAction>(
    renderer,
    (finish) =>
      new ConceptMapRenderable(
        renderer,
        map,
        (act) => finish(act),
        () => finish(undefined),
      ),
  );
}

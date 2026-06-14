import {
  BoxRenderable,
  bold,
  type CliRenderer,
  dim,
  fg,
  type KeyEvent,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import { listWindow, masteryBar, theme } from "./theme";

// The open learner model screen (D-9; v0.4): `tuitor model [track]` paints every Concept in a Track
// with a mastery bar, its retention + stability + days-until-decay, its prerequisite labels, and the
// Track's misconception tags; the learner arrows to a Concept and presses enter to start a session
// focused on it. The shape mirrors the daemon's conceptGraph + listMisconceptions reads (the CLI
// resolves prereq ids to labels and passes the view straight through), kept local so the renderer
// never imports the daemon. A full-terminal selection screen, not a Canvas mount — it runs before any
// Session opens, exactly like the home dashboard.

export type ConceptView = {
  id: string;
  label: string;
  mastery: number | undefined;
  stability: number | undefined;
  dropInDays: number | undefined;
  // Prerequisite Concepts, already resolved to LABELS by the caller (the renderer paints, never resolves).
  prereqs: string[];
};
export type ConceptGraphView = {
  track: string;
  concepts: ConceptView[];
  misconceptions: { label: string; description: string }[];
};

// The decay line for one Concept: when its most fragile card is predicted to slip (stability +
// days-to-drop, the daemon's numbers). The mastery bar above already shows the headline recall, so
// this line carries only the decay horizon — no retention token to duplicate it. A Concept with no
// attempted evidence has no decay numbers (undefined) — it shows nothing, mirroring the bar's dash.
function decayLine(c: ConceptView): string {
  if (c.dropInDays === undefined) return "";
  const stab = c.stability === undefined ? "" : `S=${c.stability.toFixed(1)}`;
  const drop = c.dropInDays <= 0 ? "decayed" : `drops in ${c.dropInDays.toFixed(1)}d`;
  return [stab, drop].filter(Boolean).join("  ·  ");
}

export class ConceptMapRenderable extends BoxRenderable {
  private selected = 0;
  private readonly concepts: ConceptView[];
  private readonly misconceptions: { label: string; description: string }[];
  private readonly body: TextRenderable;
  // How many Concepts fit below the chrome. Each Concept spans up to 3 lines (label, decay, prereqs),
  // so the height budget is divided by 3 to size the window in Concepts, not lines.
  private readonly visibleRows: number;

  constructor(
    ctx: CliRenderer,
    view: ConceptGraphView,
    // The chosen Concept's ID (not label): the CLI seeds a session focused on it AND must resolve the
    // Concept's restriction provenance by id (an untrusted-origin Concept restricts the focused session, ADR-0027).
    private readonly onSelect: (conceptId: string) => void,
    private readonly onQuit: () => void,
  ) {
    super(ctx, {
      id: "conceptmap",
      border: true,
      borderColor: theme.border,
      title: `TUItor — what you know: ${view.track}`,
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
    });
    this.concepts = view.concepts;
    this.misconceptions = view.misconceptions;
    // Reserve chrome: border (2), title, footer, both overflow indicators, and the trailing "Watch for"
    // block (its heading + one line per misconception). The rest holds Concepts at up to 3 lines each.
    const watchFor = this.misconceptions.length > 0 ? this.misconceptions.length + 2 : 0;
    const chrome = 4 + 2 + watchFor;
    this.visibleRows = Math.max(1, Math.floor((ctx.height - chrome) / 3));
    this.body = new TextRenderable(ctx, { content: this.composeBody() });
    this.add(this.body);
    this.add(
      new TextRenderable(ctx, {
        content: {
          chunks: [
            dim(
              this.concepts.length > 0
                ? "[↑↓] move   [enter] focus this concept   [q] quit"
                : '[q] quit   —   run: tuitor learn "<topic>"',
            ),
          ],
        } as StyledText,
      }),
    );
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private composeBody(): StyledText {
    const chunks: TextChunk[] = [];
    if (this.concepts.length === 0) {
      chunks.push(
        fg(theme.muted)('\nNothing mapped yet — run  tuitor learn "<topic>"  to start.\n'),
      );
      return { chunks } as StyledText;
    }
    const { start, end } = listWindow(this.concepts.length, this.selected, this.visibleRows);
    if (start > 0) chunks.push(dim(`  ↑ ${start} more\n`));
    this.concepts.slice(start, end).forEach((c, j) => {
      const i = start + j;
      const sel = i === this.selected;
      const style = sel ? fg(theme.accent) : fg(theme.text);
      chunks.push(style(`${sel ? "▸ " : "  "}${c.label.padEnd(28)} ${masteryBar(c.mastery)}\n`));
      const decay = decayLine(c);
      if (decay) chunks.push(fg(theme.muted)(`    ${decay}\n`));
      if (c.prereqs.length > 0) {
        chunks.push(fg(theme.muted)(`    needs: ${c.prereqs.join(", ")}\n`));
      }
    });
    if (end < this.concepts.length) chunks.push(dim(`  ↓ ${this.concepts.length - end} more\n`));
    if (this.misconceptions.length > 0) {
      chunks.push(bold(fg(theme.title)("\nWatch for\n")));
      for (const m of this.misconceptions) {
        chunks.push(fg(theme.wrong)(`  ⚠ ${m.label}`));
        if (m.description) chunks.push(fg(theme.muted)(` — ${m.description}`));
        chunks.push(fg(theme.text)("\n"));
      }
    }
    return { chunks } as StyledText;
  }

  private handleKey(k: KeyEvent): void {
    if (this.concepts.length === 0) {
      if (k.name === "q" || k.name === "escape" || k.name === "return") this.onQuit();
      return;
    }
    if (k.name === "up") {
      this.selected = (this.selected - 1 + this.concepts.length) % this.concepts.length;
      this.body.content = this.composeBody();
    } else if (k.name === "down") {
      this.selected = (this.selected + 1) % this.concepts.length;
      this.body.content = this.composeBody();
    } else if (k.name === "return") {
      this.onSelect(this.concepts[this.selected]?.id ?? "");
    } else if (k.name === "q" || k.name === "escape") {
      this.onQuit();
    }
  }
}

// Paint the concept map full-screen and resolve with the Concept the learner chose (enter, by LABEL —
// the CLI seeds a concept-focused session with it) or undefined (q/escape/Ctrl-C). One-shot: it tears
// itself down on a choice so the caller can open that Concept's live Session next. The renderer is
// supplied by the caller (created and destroyed there), exactly like runDashboard.
export function runConceptMap(
  renderer: CliRenderer,
  view: ConceptGraphView,
): Promise<string | undefined> {
  renderer.screenMode = "alternate-screen";
  return new Promise((resolve) => {
    let done = false;
    const onCtrlC = (k: KeyEvent): void => {
      if (k.ctrl && k.name === "c") finish(undefined);
    };
    const finish = (concept: string | undefined): void => {
      if (done) return;
      done = true;
      renderer.keyInput.off("keypress", onCtrlC); // the listener's lifetime matches the screen's
      renderer.root.remove(map.id);
      map.destroyRecursively();
      resolve(concept);
    };
    const map = new ConceptMapRenderable(
      renderer,
      view,
      (concept) => finish(concept),
      () => finish(undefined),
    );
    renderer.root.add(map);
    map.focus();
    renderer.keyInput.on("keypress", onCtrlC);
  });
}

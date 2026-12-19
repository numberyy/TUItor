import { bold, type CliRenderer, fg, type KeyEvent, StyledText } from "@opentui/core";
import type { TrackSummary } from "@tuitor/schemas";
import { Page } from "./page";
import { runFullScreenSelect } from "./selection";
import { fit, listWindow, muted, prose, shareBar, theme } from "./theme";

// The home screen: bare `tuitor` lists the learner's courses, newest first, each with a bar of how
// far the levels are toward the target and the due cards; they arrow to a course and press enter to
// continue it. A full-screen page that runs before any Session opens.

// The cells of a course row that are not its name: the mark, the bar, the percent, the check and the
// due cards.
const ROW_CHROME = 30;
// The rows of the content that are not courses: both "more" lines, the gap and the due line.
const LIST_CHROME = 4;

export class DashboardRenderable extends Page {
  private selected = 0;

  constructor(
    renderer: CliRenderer,
    private readonly tracks: TrackSummary[],
    private readonly onSelect: (track: string) => void,
    private readonly onQuit: () => void,
  ) {
    super(
      renderer,
      "dashboard",
      "Your courses",
      tracks.length > 0
        ? [
            ["↑↓", "move"],
            ["enter", "continue"],
            ["q", "quit"],
          ]
        : [["q", "quit"]],
    );
    this.repaint();
    this.onKeyDown = (k) => this.handleKey(k);
  }

  // Draw the courses that fit the window, around the selected one.
  protected paint(): void {
    if (this.tracks.length === 0) {
      this.line(prose('Nothing yet. Run `tuitor learn "<topic>"` to start.'));
      return;
    }
    const nameWidth = Math.max(12, this.contentWidth - ROW_CHROME);
    const { start, end } = listWindow(
      this.tracks.length,
      this.selected,
      this.contentRows - LIST_CHROME,
    );
    if (start > 0) this.line(muted(`  ↑ ${start} more`));
    for (const [i, t] of this.tracks.slice(start, end).entries()) {
      const selected = start + i === this.selected;
      this.line(courseRow(t, nameWidth, selected), { selected });
    }
    const below = this.tracks.length - end;
    if (below > 0) this.line(muted(`  ↓ ${below} more`));
    const due = this.tracks.reduce((n, t) => n + t.due, 0);
    if (due === 0) return;
    const cards = due === 1 ? "1 card is due." : `${due} cards are due.`;
    this.line(muted(""));
    this.line(prose(`  ${cards} Run \`tuitor review\` to review.`));
  }

  private handleKey(k: KeyEvent): void {
    if (this.tracks.length === 0) {
      if (k.name === "q" || k.name === "escape" || k.name === "return") this.onQuit();
      return;
    }
    if (k.name === "up") {
      this.selected = (this.selected - 1 + this.tracks.length) % this.tracks.length;
      this.repaint();
    } else if (k.name === "down") {
      this.selected = (this.selected + 1) % this.tracks.length;
      this.repaint();
    } else if (k.name === "return") {
      this.onSelect(this.tracks[this.selected]?.id ?? "");
    } else if (k.name === "q" || k.name === "escape") {
      this.onQuit();
    }
  }
}

function courseRow(t: TrackSummary, width: number, selected: boolean): StyledText {
  const name = fg(theme.text)(fit(t.topic, width));
  return new StyledText([
    fg(theme.accent)(selected ? "▸ " : "  "),
    selected ? bold(name) : name,
    fg(theme.text)("  "),
    ...(t.overall !== undefined ? shareBar(t.overall) : muted("no map yet     ").chunks),
    fg(theme.correct)(t.complete ? "  ✓" : "   "),
    ...(t.due > 0 ? [fg(theme.warn)(`  ${t.due} due`)] : []),
  ]);
}

// Paint the home screen full-screen and resolve with the course the learner chose (enter) or undefined
// (q/escape/Ctrl-C). One-shot: it tears itself down on a choice so the caller can open that course's
// live Session next. The renderer is supplied by the caller (created and destroyed there).
export function runDashboard(
  renderer: CliRenderer,
  tracks: TrackSummary[],
): Promise<string | undefined> {
  return runFullScreenSelect<string>(
    renderer,
    (finish) =>
      new DashboardRenderable(
        renderer,
        tracks,
        (track) => finish(track),
        () => finish(undefined),
      ),
  );
}

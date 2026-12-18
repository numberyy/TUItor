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
import type { TrackSummary } from "@tuitor/schemas";
import { runFullScreenSelect } from "./selection";
import { listWindow, percentBar, theme } from "./theme";

// The home screen: bare `tuitor` lists the learner's courses, newest first, each with a bar of how
// far the levels are toward the target and the due cards; they arrow to a course and press enter to
// continue it. A full-terminal selection screen that runs before any Session opens.

export class DashboardRenderable extends BoxRenderable {
  private selected = 0;
  private readonly body: TextRenderable;
  // How many course rows fit below the chrome (border, title, footer, overflow lines). Sized from the
  // terminal height so a long list windows around the cursor instead of clipping it.
  private readonly visibleRows: number;

  constructor(
    ctx: CliRenderer,
    private readonly tracks: TrackSummary[],
    private readonly onSelect: (track: string) => void,
    private readonly onQuit: () => void,
  ) {
    super(ctx, {
      id: "dashboard",
      border: true,
      borderColor: theme.border,
      title: "TUItor — your courses",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
    });
    // Reserve chrome: border (2), the blank top line, the footer, and both overflow indicators.
    this.visibleRows = Math.max(1, ctx.height - 6);
    this.body = new TextRenderable(ctx, { content: this.composeBody() });
    this.add(this.body);
    this.add(
      new TextRenderable(ctx, {
        content: {
          chunks: [
            dim(
              tracks.length > 0
                ? "[↑↓] move   [enter] continue   [q] quit"
                : '[q] quit   —   run: tuitor learn "<topic>"',
            ),
          ],
        } as StyledText,
      }),
    );
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private composeBody(): StyledText {
    const chunks: TextChunk[] = [fg(theme.text)("\n")];
    if (this.tracks.length === 0) {
      chunks.push(fg(theme.muted)('Nothing yet — run  tuitor learn "<topic>"  to start.\n'));
      return { chunks } as StyledText;
    }
    const { start, end } = listWindow(this.tracks.length, this.selected, this.visibleRows);
    if (start > 0) chunks.push(dim(`  ↑ ${start} more\n`));
    for (let i = start; i < end; i++) {
      const t = this.tracks[i];
      if (!t) continue;
      const sel = i === this.selected;
      const style = sel ? fg(theme.accent) : fg(theme.text);
      const due = `${t.complete ? "  ✓ complete" : ""}${t.due > 0 ? `  ${t.due} due` : ""}`;
      const name = t.topic.length > 28 ? `${t.topic.slice(0, 27)}…` : t.topic;
      const stat = t.overall !== undefined ? percentBar(t.overall) : "no skill map yet";
      chunks.push(style(`${sel ? "▸ " : "  "}${name.padEnd(30)} ${stat}${due}\n`));
    }
    if (end < this.tracks.length) chunks.push(dim(`  ↓ ${this.tracks.length - end} more\n`));
    return { chunks } as StyledText;
  }

  private handleKey(k: KeyEvent): void {
    if (this.tracks.length === 0) {
      if (k.name === "q" || k.name === "escape" || k.name === "return") this.onQuit();
      return;
    }
    if (k.name === "up") {
      this.selected = (this.selected - 1 + this.tracks.length) % this.tracks.length;
      this.body.content = this.composeBody();
    } else if (k.name === "down") {
      this.selected = (this.selected + 1) % this.tracks.length;
      this.body.content = this.composeBody();
    } else if (k.name === "return") {
      this.onSelect(this.tracks[this.selected]?.id ?? "");
    } else if (k.name === "q" || k.name === "escape") {
      this.onQuit();
    }
  }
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

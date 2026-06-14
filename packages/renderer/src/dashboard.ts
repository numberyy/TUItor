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

// The home dashboard (v0.4; ADR-0022): bare `tuitor` paints the learner's Subjects → Tracks with a
// mastery bar + due-review count, and they arrow to a Track and press enter to continue it. The shape
// mirrors the daemon's subjectOverview read (the CLI passes it straight through), kept local so the
// renderer never imports the daemon. A full-terminal selection screen, not a Canvas mount — it runs
// before any Session opens.

export type DashTrack = {
  id: string;
  topic: string;
  concepts: number;
  mastery: number | undefined;
  due: number;
};
export type DashOverview = {
  subjects: { id: string; label: string; tracks: DashTrack[] }[];
  ungrouped: DashTrack[];
};

// One selectable row: a Track plus the heading of the group it shows under.
type Row = { track: DashTrack; group: string };
type Group = { label: string; tracks: DashTrack[] };

// Group the overview for display (Subjects in order, then ungrouped Tracks under "Other"), dropping
// empty groups, and flatten to the selectable row list the arrow keys move over.
function layout(o: DashOverview): { groups: Group[]; rows: Row[] } {
  const groups: Group[] = [
    ...o.subjects.map((s) => ({ label: s.label, tracks: s.tracks })),
    ...(o.ungrouped.length > 0 ? [{ label: "Other", tracks: o.ungrouped }] : []),
  ].filter((g) => g.tracks.length > 0);
  const rows = groups.flatMap((g) => g.tracks.map((t) => ({ track: t, group: g.label })));
  return { groups, rows };
}

export class DashboardRenderable extends BoxRenderable {
  private selected = 0;
  private readonly groups: Group[];
  private readonly rows: Row[];
  private readonly body: TextRenderable;
  // How many Track rows fit below the chrome (border, title, footer, group headings, overflow lines).
  // Sized from the terminal height so a long overview windows around the cursor instead of clipping it.
  private readonly visibleRows: number;

  constructor(
    ctx: CliRenderer,
    overview: DashOverview,
    private readonly onSelect: (track: string) => void,
    private readonly onQuit: () => void,
  ) {
    super(ctx, {
      id: "dashboard",
      border: true,
      borderColor: theme.border,
      title: "TUItor — your learning",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
    });
    const l = layout(overview);
    this.groups = l.groups;
    this.rows = l.rows;
    // Reserve chrome: border (2), title, footer, every group heading (TWO lines each — the heading
    // chunk is `\n${label}\n`), and both overflow indicators. The window can span every group, so we
    // reserve all of them. Floor at 1 so a tiny terminal still shows the selected row.
    const chrome = 4 + this.groups.length * 2 + 2;
    this.visibleRows = Math.max(1, ctx.height - chrome);
    this.body = new TextRenderable(ctx, { content: this.composeBody() });
    this.add(this.body);
    this.add(
      new TextRenderable(ctx, {
        content: {
          chunks: [
            dim(
              this.rows.length > 0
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
    const chunks: TextChunk[] = [];
    if (this.rows.length === 0) {
      chunks.push(fg(theme.muted)('\nNothing yet — run  tuitor learn "<topic>"  to start.\n'));
      return { chunks } as StyledText;
    }
    const { start, end } = listWindow(this.rows.length, this.selected, this.visibleRows);
    if (start > 0) chunks.push(dim(`  ↑ ${start} more\n`));
    let i = 0;
    let gi = 0;
    let headingGroup = -1; // a group's heading prints when its first WINDOWED row appears — keyed by
    // group INDEX, not label, so two groups that happen to share a label each get their own heading.
    for (const g of this.groups) {
      for (const t of g.tracks) {
        if (i >= start && i < end) {
          if (headingGroup !== gi) {
            chunks.push(bold(fg(theme.title)(`\n${g.label}\n`)));
            headingGroup = gi;
          }
          const sel = i === this.selected;
          const style = sel ? fg(theme.accent) : fg(theme.text);
          const due = t.due > 0 ? `  ${t.due} due` : "";
          chunks.push(
            style(`${sel ? "▸ " : "  "}${t.topic.padEnd(30)} ${masteryBar(t.mastery)}${due}\n`),
          );
        }
        i += 1;
      }
      gi += 1;
    }
    if (end < this.rows.length) chunks.push(dim(`  ↓ ${this.rows.length - end} more\n`));
    return { chunks } as StyledText;
  }

  private handleKey(k: KeyEvent): void {
    if (this.rows.length === 0) {
      if (k.name === "q" || k.name === "escape" || k.name === "return") this.onQuit();
      return;
    }
    if (k.name === "up") {
      this.selected = (this.selected - 1 + this.rows.length) % this.rows.length;
      this.body.content = this.composeBody();
    } else if (k.name === "down") {
      this.selected = (this.selected + 1) % this.rows.length;
      this.body.content = this.composeBody();
    } else if (k.name === "return") {
      this.onSelect(this.rows[this.selected]?.track.id ?? "");
    } else if (k.name === "q" || k.name === "escape") {
      this.onQuit();
    }
  }
}

// Paint the dashboard full-screen and resolve with the Track the learner chose (enter) or undefined
// (q/escape/Ctrl-C). One-shot: it tears itself down on a choice so the caller can open that Track's
// live Session next. The renderer is supplied by the caller (created and destroyed there).
export function runDashboard(
  renderer: CliRenderer,
  overview: DashOverview,
): Promise<string | undefined> {
  renderer.screenMode = "alternate-screen";
  return new Promise((resolve) => {
    let done = false;
    const onCtrlC = (k: KeyEvent): void => {
      if (k.ctrl && k.name === "c") finish(undefined);
    };
    const finish = (track: string | undefined): void => {
      if (done) return;
      done = true;
      renderer.keyInput.off("keypress", onCtrlC); // the listener's lifetime matches the dashboard's
      renderer.root.remove(dash.id);
      dash.destroyRecursively();
      resolve(track);
    };
    const dash = new DashboardRenderable(
      renderer,
      overview,
      (track) => finish(track),
      () => finish(undefined),
    );
    renderer.root.add(dash);
    dash.focus();
    renderer.keyInput.on("keypress", onCtrlC);
  });
}

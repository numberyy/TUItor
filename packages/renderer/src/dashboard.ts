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
import { runFullScreenSelect } from "./selection";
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

// One selectable row: a Track plus the heading of the group it shows under, and whether an earlier
// row on the dashboard is a near-duplicate of it (marked with "≈" so the accretion is visible).
type Row = { track: DashTrack; group: string; similar: boolean };
type Group = { label: string; tracks: DashTrack[] };

// --- Title hygiene (live dogfood: 18 Tracks titled by raw shouted prompts) ----------------------
//
// The CLI now stores a clean mechanical title on create, but Tracks born before that fix carry the
// raw request prose forever ("ANIMATE A SPINNING BEYBLADE, T3 STYLE") — so the dashboard ALSO cleans
// at display time, covering old rows without a migration. This is a DUPLICATE of titleTrack/
// normalizeTopic in @tuitor/cli's flow.ts (the renderer cannot import the CLI — the dependency points
// the other way); the eventual shared home is @tuitor/schemas. Keep both in step.
const TRACK_VERB =
  "teach|learn|explain|show|tell|help|describe|cover|animate|draw|visualize|visualise|simulate|demonstrate|make|build|create";
const TRACK_QUESTION =
  "what\\s+is|what\\s+are|how\\s+to|how\\s+does|how\\s+do|why\\s+(?:is|are|does|do)";
const TRACK_FILLER = new RegExp(
  `^(?:please\\s+)?(?:can\\s+you\\s+|could\\s+you\\s+)?` +
    `(?:(?:${TRACK_VERB})\\s+(?:me\\s+)?(?:about\\s+|how\\s+(?:to\\s+|does\\s+|do\\s+)?)?` +
    `|(?:${TRACK_QUESTION})\\s+)` +
    `(?:(?:a|an|the)\\s+)?`,
  "i",
);
const TRACK_TIER_NOISE = /[\s,;:(–—-]+(?:(?:in|use|using|with)\s+)?t[123](?:\s+style)?\s*\)?\s*$/i;
const TRACK_MAX_WORDS = 8;
const TRAILING_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "of",
  "to",
  "from",
  "and",
  "or",
  "in",
  "on",
  "for",
  "with",
]);
function strippedWords(prose: string, charset: RegExp): string[] {
  const words = prose
    .replace(TRACK_TIER_NOISE, "")
    .replace(TRACK_FILLER, "")
    .replace(charset, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, TRACK_MAX_WORDS);
  while (
    words.length > 1 &&
    TRAILING_STOPWORDS.has((words[words.length - 1] ?? "").toLowerCase())
  ) {
    words.pop();
  }
  return words;
}
// The display title: de-shout an ALL-CAPS prompt, strip the request frame + tier directive,
// sentence-case. Idempotent on an already-clean title ("Rust ownership" is untouched).
export function displayTitle(topic: string): string {
  const collapsed = topic.replace(/\s+/g, " ").trim();
  const deshouted = /[a-z]/.test(collapsed) ? collapsed : collapsed.toLowerCase();
  const title = strippedWords(deshouted, /[^a-zA-Z0-9']+/g).join(" ");
  if (!title) return "Untitled";
  return title.charAt(0).toUpperCase() + title.slice(1);
}
// The near-duplicate comparison key + rule — the SAME normalization and match the CLI's learn
// steering uses (flow.ts nearDuplicateTrack), so what learn would steer into is what the dashboard
// marks: normalized-equal, or a word-boundary substring whose shorter side has ≥ 2 words.
function normalizeTopic(topic: string): string {
  return strippedWords(topic.toLowerCase(), /[^a-z0-9]+/g).join(" ");
}
function nearMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.split(" ").length >= 2 && ` ${longer} `.includes(` ${shorter} `);
}

// Group the overview for display (Subjects in order, then ungrouped Tracks under "Other"), dropping
// empty groups, and flatten to the selectable row list the arrow keys move over. Each row also learns
// whether an EARLIER row is a near-duplicate of its topic (dashboard order, so the first of a cluster
// is unmarked and every later variant carries the "≈") — visibility only, no reordering or hiding, so
// a Track can never vanish and golden frames stay a pure function of the overview.
function layout(o: DashOverview): { groups: Group[]; rows: Row[] } {
  const groups: Group[] = [
    ...o.subjects.map((s) => ({ label: s.label, tracks: s.tracks })),
    ...(o.ungrouped.length > 0 ? [{ label: "Other", tracks: o.ungrouped }] : []),
  ].filter((g) => g.tracks.length > 0);
  const seen: string[] = [];
  const rows = groups.flatMap((g) =>
    g.tracks.map((t) => {
      const norm = normalizeTopic(t.topic);
      const similar = seen.some((s) => nearMatch(s, norm));
      seen.push(norm);
      return { track: t, group: g.label, similar };
    }),
  );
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
  // Whether any Track is still unreviewed (no mastery evidence yet). When true the body carries ONE
  // explainer line instead of repeating a bleak "░░░░░ —" per row — honest ("unexplored, never
  // failing", plans/11 §2) without reading like a wall of failure on a fresh install.
  private readonly anyUnreviewed: boolean;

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
    this.anyUnreviewed = this.rows.some((r) => r.track.mastery === undefined);
    // Reserve chrome: border (2), title, footer, every group heading (TWO lines each — the heading
    // chunk is `\n${label}\n`), both overflow indicators, and the one-line unreviewed explainer when
    // it shows. The window can span every group, so we reserve all of them. Floor at 1 so a tiny
    // terminal still shows the selected row.
    const chrome = 4 + this.groups.length * 2 + 2 + (this.anyUnreviewed ? 1 : 0);
    this.visibleRows = Math.max(1, ctx.height - chrome);
    this.body = new TextRenderable(ctx, { content: this.composeBody() });
    this.add(this.body);
    // The footer gains a "≈" legend only when a near-duplicate row is actually marked — no standing
    // chrome for a state that isn't on screen.
    const similarLegend = this.rows.some((r) => r.similar) ? "   ≈ similar topic" : "";
    this.add(
      new TextRenderable(ctx, {
        content: {
          chunks: [
            dim(
              this.rows.length > 0
                ? `[↑↓] move   [enter] continue   [q] quit${similarLegend}`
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
    // The unreviewed explainer, ONCE at the top (not per row): an unreviewed Track shows its size
    // below instead of an empty bar, and this line says why — honest and less bleak than a column of
    // "░░░░░ —" on a dashboard nothing has been reviewed on yet.
    if (this.anyUnreviewed) {
      chunks.push(dim("new tracks show size — mastery fills in after your first review\n"));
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
          // The clean display title (raw legacy prompts are cleaned here; new Tracks arrive clean),
          // truncated so the stat column stays aligned; "≈" marks a near-duplicate of an earlier row.
          const title = displayTitle(t.topic);
          const name = `${this.rows[i]?.similar ? "≈ " : ""}${
            title.length > 28 ? `${title.slice(0, 27)}…` : title
          }`;
          // An unreviewed Track shows its SIZE (an honest number it does have) instead of an empty
          // mastery bar; a Track with no Concepts yet says so plainly.
          const stat =
            t.mastery !== undefined
              ? masteryBar(t.mastery)
              : t.concepts > 0
                ? `${t.concepts} concept${t.concepts === 1 ? "" : "s"}`
                : "nothing recorded yet";
          chunks.push(style(`${sel ? "▸ " : "  "}${name.padEnd(30)} ${stat}${due}\n`));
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
  return runFullScreenSelect<string>(
    renderer,
    (finish) =>
      new DashboardRenderable(
        renderer,
        overview,
        (track) => finish(track),
        () => finish(undefined),
      ),
  );
}

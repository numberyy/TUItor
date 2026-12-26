import {
  BoxRenderable,
  CliRenderEvents,
  type CliRenderer,
  fg,
  InputRenderable,
  InputRenderableEvents,
  type Renderable,
  ScrollBoxRenderable,
  StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { CodeSnippet, Picture } from "@tuitor/schemas";
import { codeView } from "./code";
import { snippetView, splitFencedCode } from "./highlight";
import { pictureView } from "./picture";
import { BAR, type KeyHint, keyHints, muted, prose, theme } from "./theme";

// The app shell: the screen frame of a lesson, an `ask` sitting and a review.
//
// Everything sits in one centered frame. The MAIN column holds, from the top: the HEADER line, a
// BOTTOM-ANCHORED ScrollBox TRANSCRIPT, a bounded STAGE that holds a code question's editor (fitted to
// its content, clamped to a share of the window and scrolling within if taller), and the COMPOSER. On a
// wide window the SIDEBAR (the skill map) stands beside the main column and replaces the header. The
// STATUS BAR is the last row: the keys that work now on the left, the host's status on the right.
//
// The main column reads BOTTOM-UP, like a chat: transcript lines hug the bottom of their region
// (directly above the stage and the composer), so the question, the editor and the composer form ONE
// connected block, and the free space of a young session collects in ONE place, on top.

// The rows the bounded stage may take of a window this high. A taller activity scrolls WITHIN the
// stage, so an editor never eats the whole screen, and the transcript and the composer stay on it.
export function stageRows(windowRows: number): number {
  return Math.floor(windowRows * 0.55);
}

// Full-width responsive 70/30 layout (Spec 20 PR 2): the frame spans 100% of the terminal width.
// Plain prose lines keep a comfortable reading measure (~100 cols), while diagrams, code snippets,
// the code editor, and the composer expand to fill the main canvas cleanly. The right skill-map
// rail adapts to ~28% width (clamped 30..44 cols), auto-collapses below 100 cols, and toggles
// anytime via Ctrl+B.
export const PROSE_MEASURE = 100;
const SIDEBAR_FROM = 108;
export function sidebarWidthFor(terminalCols: number): number {
  return Math.max(36, Math.min(44, Math.floor(terminalCols * 0.28)));
}
export const SIDEBAR_TEXT_WIDTH = 38;

// A scrollbar that stays in the background.
export const SCROLLBAR = {
  trackOptions: { foregroundColor: theme.border, backgroundColor: theme.bg },
};

// The keys while the composer has focus. The bare-letter keys work only when nothing has focus, so the
// status bar never shows a key that would be typed into the answer.
const COMPOSER_KEYS: KeyHint[] = [
  ["enter", "send"],
  ["tab", "shortcuts"],
  ["ctrl-c", "quit"],
  ["pgup", "scroll"],
];

// A ScrollBox's content is at least as tall as its viewport, so a box of height "auto" opens at its
// maxHeight. Without that minimum the box is as tall as its content.
export const FIT_CONTENT = { minHeight: 0 };

// What a transcript line or paragraph holds: styled text, program code, a numbered/highlighted
// code snippet, or the picture of a question.
export type Content =
  | StyledText
  | { code: string; language?: string }
  | { snippet: CodeSnippet }
  | { picture: Picture };

// A tutor block in the transcript (Shell.printBlock).
export type Block = { settle: () => void; add: (parts: Content[]) => void };

export type ShellOptions = {
  // The learner's composer. When provided, the Shell adds a single-line input below the stage; on Enter
  // it clears and hands the trimmed text to `submit` (the live session sends it through the Lesson).
  // Enter with no text calls `empty`. Absent → no input is wired (a test Shell with no learner present).
  input?: { submit: (text: string) => void; empty?: () => void };
  // The wall clock the "thinking…" line counts elapsed seconds from. The Shell is a CLIENT,
  // not daemon/harness logic, so a wall clock for a transient indicator is allowed (ADR-0010) — but
  // the seam stays injected so the elapsed-time indicator is unit-testable (a test advances a fake
  // clock and re-renders). Defaults to Date.now at runtime.
  clock?: () => number;
  // The ticker that turns the spinner and refreshes the elapsed-thinking count. Injected so a test fires
  // the tick on demand (deterministic, no real sleep) and asserts no leaked interval; defaults to a real
  // setInterval/clearInterval pair at runtime. `start` returns an opaque handle `stop` later clears.
  ticker?: ShellTicker;
};

// The injectable ticker for the thinking line. `start` schedules `fn` to run
// every `ms` and returns a handle; `stop` cancels it. The runtime default wraps setInterval; a test
// stands in a controllable one (capture `fn`, fire it by hand, assert `stop` was called → no leak).
export type ShellTicker = {
  start(fn: () => void, ms: number): unknown;
  stop(handle: unknown): void;
};

const REAL_TICKER: ShellTicker = {
  start: (fn, ms) => setInterval(fn, ms),
  stop: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

// The braille spinner on the thinking line: one frame per tick.
const TICK_MS = 100;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// The no-progress watchdog (closes the HANG case the error line misses): a failed model call reaches the
// screen as a tutor line, but a dead credential, a network stall, or a wedged agent produces nothing at
// all — just an ever-counting "thinking…". A Socratic turn takes seconds, so a wait this long means the
// tutor is not responding, not merely slow: surface an actionable line in-frame. Env-overridable.
const NO_PROGRESS_SECONDS =
  Number.parseInt(process.env.TUITOR_NO_PROGRESS_SECONDS ?? "60", 10) || 60;
const NO_PROGRESS_MESSAGE =
  "No response from the tutor yet — usually a connection or sign-in problem. Press Ctrl-C, then run `tuitor doctor`.";

// The longest answer, in characters: the next model calls hold it too.
const MAX_ANSWER = 10_000;
const CUT = " Full: 10,000 characters, the rest is cut ";

// opentui cuts a text that is too long and says nothing, and it deletes the line breaks of a paste, which
// would join the words around them.
class AnswerInput extends InputRenderable {
  onCut?: () => void;

  insertText(text: string): void {
    const line = text.replace(/[\r\n]+/g, " ");
    const room = this.maxLength - this.plainText.length + this.getSelectedText().length;
    super.insertText(line);
    if (line.length > room) this.onCut?.();
  }
}

export class Shell {
  readonly transcript: ScrollBoxRenderable;
  // The learner-message input, present only when `options.input` was given (the live Shell). Public
  // so a test can drive it (focus + submit) and assert the emitted event.
  input?: InputRenderable;
  // All that the shell shows, centered in the window.
  private readonly frame: BoxRenderable;
  // The header line above the transcript, and the sidebar that replaces it on a wide window.
  private readonly header: BoxRenderable;
  private readonly sidebar: ScrollBoxRenderable;
  // The composer's frame, the status bar's two cells, and the keys of the neutral state.
  private composer?: BoxRenderable;
  private readonly keys: TextRenderable;
  private readonly status: TextRenderable;
  private neutralKeys: KeyHint[] = [["q", "quit"]];
  // The bounded STAGE region: a code question's editor mounts HERE — a clamped region inside the
  // column, ABOVE the input. One activity at a time. `stageActivity` holds the current renderable so
  // unmount(id) finds and clears it; the stage box scrolls within if the activity is taller than its
  // clamped height.
  private readonly stage: ScrollBoxRenderable;
  private stageActivity?: { id: string; renderable: Renderable; keys: KeyHint[] };
  // The thinking line in the transcript: the spinner and the elapsed clock. Built by setThinking(true),
  // destroyed by setThinking(false).
  private thinking?: BoxRenderable;
  private thinkingClock?: TextRenderable;
  private thinkingLabel = "The tutor is thinking";
  // Ephemeral streaming preview block (PR 2): rendered live while the tutor streams prose/explain
  // tokens, and cleared cleanly before any authoritative `track` / `text` / `notice` / `stream_reset`.
  private stream?: { id: string; text: string; box: BoxRenderable };
  // Whether the user toggled the right rail off with Ctrl+B.
  private sidebarHidden = false;
  // The spinner frame index, advanced one step per tick.
  private spinnerFrame = 0;
  // The wall-clock reading when setThinking(true) was called, so the line can show elapsed
  // seconds, and the ticker that refreshes it.
  private thinkingSince = 0;
  private thinkingTimer?: unknown;
  // The watchdog adds its warning row at most once per thinking line.
  private noProgressWarned = false;
  // The injected wall clock for the elapsed-thinking indicator (ADR-0010: a client may read a wall
  // clock for a transient UI indicator; the seam stays injected so a test drives a fake clock).
  private readonly clock: () => number;
  // The injected ticker that refreshes the thinking line (default: real setInterval).
  private readonly ticker: ShellTicker;

  constructor(
    readonly renderer: CliRenderer,
    options: ShellOptions = {},
  ) {
    this.clock = options.clock ?? Date.now;
    this.ticker = options.ticker ?? REAL_TICKER;
    const root = new BoxRenderable(renderer, {
      id: "shell-root",
      width: "100%",
      height: "100%",
      backgroundColor: theme.bg,
    });
    this.frame = new BoxRenderable(renderer, {
      flexDirection: "column",
      width: "100%",
      height: "100%",
      paddingX: 1,
    });
    const columns = new BoxRenderable(renderer, {
      flexDirection: "row",
      width: "100%",
      flexGrow: 1,
      flexShrink: 1,
    });
    const main = new BoxRenderable(renderer, {
      flexDirection: "column",
      flexGrow: 1,
      flexShrink: 1,
      height: "100%",
    });
    this.header = new BoxRenderable(renderer, { width: "100%", flexShrink: 0 });
    this.sidebar = new ScrollBoxRenderable(renderer, {
      id: "sidebar",
      width: sidebarWidthFor(renderer.width),
      height: "100%",
      flexShrink: 0,
      border: ["left"],
      borderColor: theme.border,
      paddingLeft: 2,
      paddingTop: 1,
      marginLeft: 2,
      scrollY: true,
      verticalScrollbarOptions: SCROLLBAR,
      visible: false,
    });
    // BOTTOM-ANCHORED with sticky scroll (the lesson-layout fix): blocks hug the bottom of the
    // transcript region — directly above the stage/input — so the narration reads connected to the
    // active activity instead of sitting at the very top with a dead void between them, and once
    // content overflows the view follows the newest block (scrolling up disengages, scrolling back
    // to the bottom re-engages — opentui's stickyStart re-engage point). The anchoring needs BOTH
    // halves: `stickyStart: "bottom"` alone was the old §watch rough edge (short content out of
    // view) because the ScrollBox's scroll content is min-height 100% of the viewport with children
    // TOP-aligned inside it — `contentOptions.justifyContent: "flex-end"` is what pins a short
    // session's blocks to the visible bottom edge while the sticky half owns the overflow case
    // (the shell tests lock the pairing).
    this.transcript = new ScrollBoxRenderable(renderer, {
      id: "transcript",
      flexGrow: 1,
      width: "100%",
      stickyScroll: true,
      stickyStart: "bottom",
      scrollY: true,
      verticalScrollbarOptions: SCROLLBAR,
      contentOptions: { justifyContent: "flex-end", paddingRight: 1 },
    });
    // The bounded STAGE: the editor lands here. flexShrink:0 so its height holds. It starts COLLAPSED
    // (height 0); only mountFocus expands it, and clearStage collapses it back. Sits BELOW the transcript
    // and ABOVE the input, so the input bar is always visible.
    this.stage = new ScrollBoxRenderable(renderer, {
      id: "stage",
      width: "100%",
      height: 0,
      maxHeight: stageRows(renderer.height),
      flexShrink: 0,
      scrollY: true,
      verticalScrollbarOptions: SCROLLBAR,
      contentOptions: FIT_CONTENT,
    });
    // A click gives the focus to the first focusable box under it, and a ScrollBox is one (its constructor
    // option does not change that). The letters typed after the click would then be commands.
    for (const region of [this.sidebar, this.transcript, this.stage]) region.focusable = false;
    main.add(this.header);
    main.add(this.transcript);
    main.add(this.stage);
    // The composer sits under the stage: the learner types here, and it is ALWAYS visible.
    if (options.input) main.add(this.buildComposer(options.input));
    columns.add(main);
    columns.add(this.sidebar);

    const statusBar = new BoxRenderable(renderer, {
      id: "status-bar",
      flexDirection: "row",
      justifyContent: "space-between",
      width: "100%",
      height: 1,
      flexShrink: 0,
      paddingX: 1,
    });
    this.keys = new TextRenderable(renderer, { wrapMode: "none" });
    this.status = new TextRenderable(renderer, { wrapMode: "none" });
    statusBar.add(this.keys);
    statusBar.add(this.status);

    this.frame.add(columns);
    this.frame.add(statusBar);
    root.add(this.frame);
    renderer.root.add(root);
    renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, this.showFocus);
    renderer.on(CliRenderEvents.RESIZE, this.arrange);
    renderer.keyInput.on("keypress", this.scrollKeys);
    this.showFocus();
  }

  // Page Up and Page Down scroll the transcript, wherever the focus is: on a small window a code
  // question's editor leaves only a few rows for the question above it.
  private readonly scrollKeys = (key: { name: string }): void => {
    const step = Math.max(1, this.transcript.viewport.height - 2);
    if (key.name === "pageup") this.transcript.scrollBy(-step);
    else if (key.name === "pagedown") this.transcript.scrollBy(step);
  };

  private buildComposer({ submit, empty }: NonNullable<ShellOptions["input"]>): BoxRenderable {
    const composer = new BoxRenderable(this.renderer, {
      id: "composer",
      flexDirection: "row",
      width: "100%",
      flexShrink: 0,
      marginTop: 1,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      titleColor: theme.warn,
      paddingX: 1,
    });
    const input = new AnswerInput(this.renderer, {
      id: "learner-input",
      maxLength: MAX_ANSWER,
      width: 0,
      flexGrow: 1,
      placeholder: "type your answer…",
      placeholderColor: theme.muted,
      textColor: theme.text,
      focusedTextColor: theme.text,
      backgroundColor: "transparent",
      focusedBackgroundColor: "transparent",
      cursorColor: theme.accent,
    });
    input.on(InputRenderableEvents.INPUT, () => {
      composer.title = undefined;
    });
    input.onCut = () => {
      composer.title = CUT;
    };
    input.on(InputRenderableEvents.ENTER, (value: string) => {
      const text = value.trim();
      if (text.length === 0) {
        empty?.();
        return;
      }
      input.value = "";
      submit(text);
    });
    composer.add(
      new TextRenderable(this.renderer, {
        width: 2,
        flexShrink: 0,
        content: new StyledText([fg(theme.accent)("❯")]),
      }),
    );
    composer.add(input);
    this.composer = composer;
    this.input = input;
    return composer;
  }

  // Show where typed keys go: the composer's frame lights up while it has focus, and the status bar names
  // the keys that work now.
  private readonly showFocus = (): void => {
    const typing = this.input?.focused === true;
    if (this.composer) this.composer.borderColor = typing ? theme.accent : theme.border;
    const stage = this.stageActivity;
    const keys = typing
      ? COMPOSER_KEYS
      : stage && holds(stage.renderable, this.renderer.currentFocusedRenderable)
        ? stage.keys
        : this.neutralKeys;
    this.keys.content = keyHints(this.fitting(keys));
  };

  // The hints that fit beside the status, most useful first: a small window drops the last ones.
  private fitting(keys: KeyHint[]): KeyHint[] {
    const canToggleRail =
      this.renderer.width >= SIDEBAR_FROM && this.sidebar.getChildren().length > 0;
    const all: KeyHint[] = canToggleRail ? [...keys, ["ctrl-b", "panel"]] : keys;
    const room = this.renderer.width - 6 - this.status.plainText.length;
    let used = 0;
    return all.filter(([key, does]) => {
      used += key.length + does.length + 4;
      return used <= room + 3;
    });
  }

  // Fit the window: full 100% terminal width, responsive 70/30 right rail (collapsible via Ctrl+B).
  private readonly arrange = (): void => {
    const hasSidebar = this.sidebar.getChildren().length > 0;
    const wide = this.renderer.width >= SIDEBAR_FROM && hasSidebar && !this.sidebarHidden;
    this.sidebar.width = sidebarWidthFor(this.renderer.width);
    this.sidebar.visible = wide;
    this.header.visible = !wide;
    this.stage.maxHeight = stageRows(this.renderer.height);
    this.showFocus();
  };

  // Current inner text width of the right rail (for building responsive skill-map columns).
  sidebarTextWidth(): number {
    return Math.max(32, sidebarWidthFor(Math.max(this.renderer.width, SIDEBAR_FROM)) - 4);
  }

  // Toggle the right rail on/off (`Ctrl+B`). Returns whether the sidebar is now visible.
  toggleSidebar(): boolean {
    this.sidebarHidden = !this.sidebarHidden;
    this.arrange();
    this.renderer.requestRender();
    return this.sidebar.visible;
  }

  // The keys that work while neither the composer nor an editor has focus.
  setKeys(keys: KeyHint[]): void {
    this.neutralKeys = keys;
    this.showFocus();
  }

  // The right end of the status bar (the session's tokens, or the cards left).
  setStatus(text: string): void {
    this.status.content = muted(text);
    this.showFocus();
  }

  // What the sitting is about: a header line, and a sidebar that replaces it on a wide window.
  setHeading(header: Renderable, sidebar?: Renderable): void {
    for (const [region, content] of [
      [this.header, header],
      [this.sidebar, sidebar],
    ] as const) {
      for (const child of region.getChildren()) {
        region.remove(child);
        child.destroyRecursively();
      }
      if (content) region.add(content);
    }
    this.arrange();
    this.renderer.requestRender();
  }

  // Mount an activity (a code question's editor) into the bounded STAGE region inside the column, with
  // the keys that work in it. The composer (and the transcript and status bar) stay visible. The stage
  // is as tall as the activity and follows it as it grows, up to its share of the screen; a taller
  // activity scrolls within. One activity at a time: a second mount replaces the first, and the prior
  // renderable is destroyed.
  mountFocus(renderable: Renderable, keys: KeyHint[] = []): { id: string; renderable: Renderable } {
    this.clearStage();
    this.stage.height = "auto";
    this.stage.add(renderable);
    if (this.composer) this.composer.marginTop = 0;
    this.stageActivity = { id: renderable.id, renderable, keys };
    renderable.focus();
    return { id: renderable.id, renderable };
  }

  // Tear down the active stage activity. Destroys the activity renderable and empties the
  // stage (which collapses back to zero height), leaving the transcript, the composer and the status bar untouched —
  // the learner is back where they left off, the input still typeable. Idempotent; a no-op when the
  // stage is empty.
  private clearStage(): void {
    const t = this.stageActivity;
    if (!t) return;
    this.stageActivity = undefined;
    this.stage.remove(t.renderable);
    t.renderable.destroyRecursively();
    // Collapse the empty stage back to zero height so the transcript reclaims the space (the flow-only
    // layout returns exactly).
    this.stage.height = 0;
    if (this.composer) this.composer.marginTop = 1;
  }

  // Focus the composer so a keyboard learner can type to the tutor without a
  // mouse click — opentui autofocuses only on a mouse click. The host focuses it on startup and
  // cycles back to it with Tab. A no-op on a Shell with no input (a test Shell).
  focusInput(): void {
    this.input?.focus();
  }

  // Unmount the stage activity with this id (the editor of an answered code question).
  unmount(id: string): void {
    if (this.stageActivity?.id === id) this.clearStage();
  }

  // Append the learner's words to the transcript, after the mark the composer shows. The learner may
  // have scrolled back to read before the answer: the view goes to the end, where the reply comes.
  echoLearnerMessage(said: string | { code: string; language?: string }): void {
    this.printLine(typeof said === "string" ? new StyledText([fg(theme.text)(said)]) : said, {
      mark: fg(theme.accent)("❯"),
      gap: true,
    });
    this.transcript.scrollTo(Number.POSITIVE_INFINITY);
  }

  // Append one line to the transcript. The text wraps in its own column, two cells in, after an
  // optional one-cell `mark`; `gap` puts an empty row above it.
  printLine(content: Content, options: { mark?: TextChunk; gap?: boolean } = {}): void {
    const row = new BoxRenderable(this.renderer, {
      flexDirection: "row",
      width: "100%",
      flexShrink: 0,
      marginTop: options.gap ? 1 : 0,
    });
    row.add(
      new TextRenderable(this.renderer, {
        width: 2,
        flexShrink: 0,
        content: new StyledText(options.mark ? [options.mark] : []),
      }),
    );
    const text = this.contentView(content);
    text.flexGrow = 1;
    row.add(text);
    this.transcript.add(row);
    this.renderer.requestRender();
  }

  private contentView(content: Content): Renderable {
    if (content instanceof StyledText) {
      return new TextRenderable(this.renderer, {
        wrapMode: "word",
        maxWidth: PROSE_MEASURE,
        content,
      });
    }
    if ("snippet" in content) return snippetView(this.renderer, content.snippet);
    return "code" in content
      ? codeView(this.renderer, content.code, content.language)
      : pictureView(this.renderer, content.picture);
  }

  // Append a tutor block to the transcript: paragraphs beside a bar. The bar of an `open` block is
  // bright, for the question the learner must answer now; `settle` dims it and takes the bold off its
  // text, so only the open question stands out. `add` puts more parts in the block, and brings them into
  // view.
  printBlock(parts: Content[], open = false, accentColor = theme.accent): Block {
    const block = new BoxRenderable(this.renderer, {
      flexDirection: "column",
      width: "100%",
      flexShrink: 0,
      marginTop: 1,
      border: ["left"],
      customBorderChars: BAR,
      borderColor: open ? accentColor : theme.border,
      paddingLeft: 1,
    });
    const shown: { part: Content; view: Renderable }[] = [];
    const show = (more: Content[]) => {
      for (const part of more) {
        const view = this.contentView(part);
        view.width = "100%";
        view.flexShrink = 0;
        block.add(view);
        shown.push({ part, view });
      }
      this.renderer.requestRender();
    };
    show(parts);
    this.transcript.add(block);
    return {
      settle: () => {
        block.borderColor = theme.border;
        for (const { part, view } of shown) {
          if (part instanceof StyledText && view instanceof TextRenderable)
            view.content = plain(part);
        }
      },
      add: (more) => {
        show(more);
        this.transcript.scrollTo(Number.POSITIVE_INFINITY);
      },
    };
  }

  // The composer's hint text (what kind of answer the open question wants).
  setPlaceholder(text: string): void {
    if (this.input) this.input.placeholder = text;
  }

  // Append live streamed prose tokens into an ephemeral preview block. Re-renders Markdown fenced
  // code blocks with `#16` syntax highlighting as they stream. Cleared automatically before any
  // authoritative `track` / `text` / `notice` or on `stream_reset` (refused turns leave no ghost).
  appendStream(streamId: string, delta: string): void {
    if (delta.length === 0) return;
    if (this.stream && this.stream.id !== streamId) this.clearStream();
    if (!this.stream) {
      // Hide the generic spinner as soon as live tokens begin streaming (still re-shown if status arrives).
      this.setThinking(false);
      const box = new BoxRenderable(this.renderer, {
        flexDirection: "column",
        width: "100%",
        flexShrink: 0,
        marginTop: 1,
        border: ["left"],
        customBorderChars: BAR,
        borderColor: theme.accent,
        paddingLeft: 1,
      });
      this.transcript.add(box);
      this.stream = { id: streamId, text: "", box };
    }
    this.stream.text += delta;
    const { box, text } = this.stream;
    for (const child of box.getChildren()) {
      box.remove(child);
      child.destroyRecursively();
    }
    for (const seg of splitFencedCode(text)) {
      const view =
        seg.kind === "snippet"
          ? snippetView(this.renderer, seg.snippet)
          : new TextRenderable(this.renderer, {
              wrapMode: "word",
              maxWidth: PROSE_MEASURE,
              content: prose(seg.text),
            });
      view.width = "100%";
      view.flexShrink = 0;
      box.add(view);
    }
    this.transcript.scrollTo(Number.POSITIVE_INFINITY);
    this.renderer.requestRender();
  }

  // Remove the ephemeral streaming preview block (called on `stream_reset` or before authoritative paint).
  clearStream(streamId?: string): void {
    if (!this.stream) return;
    if (streamId !== undefined && this.stream.id !== streamId) return;
    this.transcript.remove(this.stream.box);
    this.stream.box.destroyRecursively();
    this.stream = undefined;
    this.renderer.requestRender();
  }

  // Update the live status text on the thinking spinner (e.g. "Building diagram…", "Grading…").
  setThinkingStatus(label: string): void {
    let end = label.length;
    while (end > 0) {
      const ch = label[end - 1];
      if (ch === "…" || ch === "." || ch === " " || ch === "\t") end -= 1;
      else break;
    }
    const clean = label.slice(0, end);
    if (!this.thinking) this.setThinking(true);
    this.thinkingLabel = clean;
    if (this.thinkingClock) {
      this.thinkingClock.content = this.thinkingContent();
      this.renderer.requestRender();
    }
  }

  // Show / remove the thinking line: the spinner and how long the wait is. One ticker turns the spinner
  // and advances the clock. Idempotent: (true) twice keeps the one line and its running clock; (false)
  // with none is a no-op.
  setThinking(on: boolean): void {
    if (on) {
      if (this.thinking) return;
      this.thinkingLabel = "The tutor is thinking";
      this.thinkingSince = this.clock();
      this.spinnerFrame = 0;
      this.noProgressWarned = false;
      this.thinking = new BoxRenderable(this.renderer, {
        flexDirection: "column",
        width: "100%",
        flexShrink: 0,
        marginTop: 1,
      });
      this.thinkingClock = new TextRenderable(this.renderer, {
        flexShrink: 0,
        content: this.thinkingContent(),
      });
      this.thinking.add(this.thinkingClock);
      this.transcript.add(this.thinking);
      this.thinkingTimer = this.ticker.start(() => this.refreshThinking(), TICK_MS);
      this.renderer.requestRender();
      return;
    }
    this.stopTicker();
    this.thinkingLabel = "The tutor is thinking";
    if (!this.thinking) return;
    this.transcript.remove(this.thinking);
    this.thinking.destroyRecursively();
    this.thinking = undefined;
    this.thinkingClock = undefined;
    this.renderer.requestRender();
  }

  private thinkingContent(): StyledText {
    const seconds = Math.max(0, Math.floor((this.clock() - this.thinkingSince) / 1000));
    return new StyledText([
      fg(theme.accent)(`${SPINNER_FRAMES[this.spinnerFrame]} `),
      fg(theme.muted)(`${this.thinkingLabel}… ${seconds}s`),
    ]);
  }

  // The ticker body: advance the spinner, restamp the clock, and add the watchdog line once if the wait
  // has run past NO_PROGRESS_SECONDS. A no-op if the line is already gone.
  private refreshThinking(): void {
    if (!this.thinking || !this.thinkingClock) return;
    this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
    this.thinkingClock.content = this.thinkingContent();
    if (!this.noProgressWarned && this.clock() - this.thinkingSince >= NO_PROGRESS_SECONDS * 1000) {
      this.noProgressWarned = true;
      this.thinking.add(
        new TextRenderable(this.renderer, {
          wrapMode: "word",
          width: "100%",
          flexShrink: 0,
          content: prose(NO_PROGRESS_MESSAGE, false, theme.warn),
        }),
      );
    }
    this.renderer.requestRender();
  }

  // A TRANSIENT system line in the transcript: for example the daemon's notice that the agent
  // supervisor gave up after a crash loop, so the learner sees an actionable error instead of an
  // eternal "thinking…". Clears the thinking line first (the wait is over, badly), then appends the
  // line: red (theme.wrong) for an error, dim (theme.muted) for info.
  showNotice(text: string, level: "error" | "info"): void {
    this.clearStream();
    this.setThinking(false);
    const error = level === "error";
    this.printLine(prose(text, false, error ? theme.wrong : theme.muted), {
      mark: error ? fg(theme.wrong)("!") : fg(theme.muted)("·"),
      gap: true,
    });
  }

  // Release the thinking ticker and the renderer listeners on session teardown, so neither outlives the
  // screen. Idempotent.
  destroy(): void {
    this.stopTicker();
    this.renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, this.showFocus);
    this.renderer.off(CliRenderEvents.RESIZE, this.arrange);
    this.renderer.keyInput.off("keypress", this.scrollKeys);
  }

  private stopTicker(): void {
    if (this.thinkingTimer === undefined) return;
    this.ticker.stop(this.thinkingTimer);
    this.thinkingTimer = undefined;
  }
}

function plain(text: StyledText): StyledText {
  return new StyledText(text.chunks.map((chunk) => ({ ...chunk, attributes: 0 })));
}

function holds(ancestor: Renderable, node: Renderable | null): boolean {
  for (let n: Renderable | null = node; n !== null; n = n.parent) if (n === ancestor) return true;
  return false;
}

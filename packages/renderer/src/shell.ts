import {
  BoxRenderable,
  type CliRenderer,
  fg,
  InputRenderable,
  InputRenderableEvents,
  type Renderable,
  ScrollBoxRenderable,
  type StyledText,
  TextRenderable,
} from "@opentui/core";
import { theme } from "./theme";

// The app shell: a transcript-shaped floor with a pinned footer.
// opentui's split-footer screen mode keeps real terminal scrollback above a pinned region
// — the conversation scrolls in native scrollback while the status bar stays put. That API
// is weeks old upstream, so the shell takes one flag (`screenMode`) that drops to the
// boring, robust alternate-screen mode (the whole UI in one buffer, no native scrollback),
// keeping the fallback one config flag away (a standing watch item, cross-cutting §watch).
//
// Inside either mode the layout is one column: a pinned PANEL on TOP (the lesson's skill map, set by
// the Lesson through setPanel), then a BOTTOM-ANCHORED ScrollBox TRANSCRIPT (the lesson's lines), then
// a bounded STAGE that holds a code question's editor (fitted to its content, clamped to a fraction of
// the viewport and scrolling within if taller), then the always-visible learner-message INPUT, then the
// pinned FOOTER (the status bar).
//
// The column reads BOTTOM-UP, like a chat: transcript lines hug the bottom of their region (directly
// above the stage and input) and the stage hugs its editor's real height, so the lesson, the editor
// and the input form ONE connected block at the bottom of the screen, and the free space of a young
// session collects in ONE place — under the panel.

export type ShellMode = "split-footer" | "alternate-screen";

// The fraction of the viewport the bounded stage may occupy. A stage activity is clamped to this many
// rows (with a small floor for tiny terminals) and scrolls WITHIN the stage if its content is taller —
// so a tall editor never eats the whole screen, and the transcript + panel + input stay on screen.
const STAGE_VIEWPORT_FRACTION = 0.55;
const MIN_STAGE_ROWS = 6;

// The pinned PANEL on top is bounded too: it may take at most this fraction of the viewport (floored
// for tiny terminals) and scrolls within if its content is taller, so a long skill map never pushes
// the transcript off the screen.
const PANEL_VIEWPORT_FRACTION = 0.34;
const MIN_PANEL_ROWS = 5;

export type ShellOptions = {
  mode?: ShellMode;
  footerHeight?: number;
  // The learner's composer. When provided, the Shell adds a single-line input below the stage; on Enter
  // it clears and hands the trimmed text to `submit` (the live session sends it through the Lesson).
  // Absent → no input is wired (a test Shell with no learner present).
  input?: { submit: (text: string) => void };
  // The wall clock the "thinking…" line counts elapsed seconds from. The Shell is a CLIENT,
  // not daemon/harness logic, so a wall clock for a transient indicator is allowed (ADR-0010) — but
  // the seam stays injected so the elapsed-time indicator is unit-testable (a test advances a fake
  // clock and re-renders). Defaults to Date.now at runtime.
  clock?: () => number;
  // The ~1s ticker that refreshes the elapsed-thinking count. Injected so a test fires the
  // tick on demand (deterministic, no real sleep) and asserts no leaked interval; defaults to a real
  // setInterval/clearInterval pair at runtime. `start` returns an opaque handle `stop` later clears.
  ticker?: ShellTicker;
};

// The injectable ~1s ticker for the elapsed-thinking line. `start` schedules `fn` to run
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

// The braille spinner on the thinking line. Advanced one frame per ~1s ticker tick (the same injected
// ticker that re-stamps the elapsed clock) — no side timer (the tick-driven-repaint rule, ADR-0010).
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// The no-progress watchdog (closes the HANG case the error line misses): a failed model call reaches the
// screen as a tutor line, but a dead credential, a network stall, or a wedged agent produces nothing at
// all — just an ever-counting "thinking…". A Socratic turn takes seconds, so a wait this long means the
// tutor is not responding, not merely slow: surface an actionable line in-frame. Env-overridable.
const NO_PROGRESS_SECONDS =
  Number.parseInt(process.env.TUITOR_NO_PROGRESS_SECONDS ?? "60", 10) || 60;
const NO_PROGRESS_MESSAGE =
  "⚠ No response from the tutor yet — usually a connection or sign-in problem. Press Ctrl-C, then run `tuitor doctor`.";

export class Shell {
  readonly transcript: ScrollBoxRenderable;
  readonly footer: BoxRenderable;
  // The learner-message input, present only when `options.input` was given (the live Shell). Public
  // so a test can drive it (focus + submit) and assert the emitted event.
  readonly input?: InputRenderable;
  // The pinned PANEL region at the TOP of the column: empty (zero-height) until setPanel gives it
  // content, then held to a FIXED height clamped to a fraction of the viewport (scrolling within if
  // taller), so it never pushes the transcript off the screen and the transcript never bleeds up into it.
  private readonly panel: ScrollBoxRenderable;
  // The bounded STAGE region: a code question's editor mounts HERE — a clamped region inside the
  // column, ABOVE the input. One activity at a time. `stageActivity` holds the current renderable so
  // unmount(id) finds and clears it; the stage box scrolls within if the activity is taller than its
  // clamped height.
  private readonly stage: ScrollBoxRenderable;
  private stageActivity?: { id: string; renderable: Renderable };
  // The thinking line: ONE BoxRenderable in the transcript floor with the elapsed clock + spinner (left)
  // and the live usage (right). Built by setThinking(true), destroyed by setThinking(false).
  private progressTree?: BoxRenderable;
  private headerClock?: TextRenderable;
  private headerUsage?: TextRenderable;
  // The latest live usage, restamped per `usage` op and re-applied on each tick.
  private liveUsage?: { totalTokens: number; costUsd?: number };
  // The spinner frame index, advanced one step per ~1s tick.
  private spinnerFrame = 0;
  // The wall-clock reading when setThinking(true) was called, so the header can show elapsed
  // seconds, and the ~1s ticker that refreshes it. Both cleared by setThinking(false) AND destroy()
  // so the interval never leaks past the tree it updates.
  private thinkingSince = 0;
  private thinkingTimer?: unknown;
  // The watchdog adds its warning row at most once per thinking line.
  private noProgressWarned = false;
  // The injected wall clock for the elapsed-thinking indicator (ADR-0010: a client may read a wall
  // clock for a transient UI indicator; the seam stays injected so a test drives a fake clock).
  private readonly clock: () => number;
  // The injected ~1s ticker that refreshes the elapsed count (default: real setInterval).
  private readonly ticker: ShellTicker;

  constructor(
    readonly renderer: CliRenderer,
    options: ShellOptions = {},
  ) {
    this.clock = options.clock ?? Date.now;
    this.ticker = options.ticker ?? REAL_TICKER;
    const mode: ShellMode = options.mode ?? "split-footer";
    const footerHeight = options.footerHeight ?? 1;
    // Drive the real renderer into the chosen mode. In split-footer the footer height is the
    // pinned region the daemon-attached renderer reserves; in alternate-screen everything
    // lives in one buffer and the footer is just the bottom row of our own column.
    renderer.screenMode = mode === "split-footer" ? "split-footer" : "alternate-screen";
    if (mode === "split-footer") renderer.footerHeight = footerHeight;

    const root = new BoxRenderable(renderer, {
      id: "shell-root",
      flexDirection: "column",
      width: "100%",
      height: "100%",
    });
    // The pinned PANEL at the very top. Starts COLLAPSED (height 0); setPanel opens it.
    this.panel = new ScrollBoxRenderable(renderer, {
      id: "panel",
      width: "100%",
      height: 0,
      flexShrink: 0,
      scrollY: true,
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
    // (verified empirically against opentui 0.4.1; lesson-layout tests lock the pairing).
    this.transcript = new ScrollBoxRenderable(renderer, {
      id: "transcript",
      flexGrow: 1,
      width: "100%",
      stickyScroll: true,
      stickyStart: "bottom",
      scrollY: true,
      contentOptions: { justifyContent: "flex-end" },
    });
    // The bounded STAGE: the editor lands here, clamped to a fraction of the viewport (set per-mount)
    // and scrolling within if taller. flexShrink:0 so the clamp holds. It starts COLLAPSED (height 0);
    // only mountFocus expands it, and clearStage collapses it back. Sits BELOW the transcript and ABOVE
    // the input, so the input bar is always visible.
    this.stage = new ScrollBoxRenderable(renderer, {
      id: "stage",
      width: "100%",
      height: 0,
      flexShrink: 0,
      scrollY: true,
    });
    this.footer = new BoxRenderable(renderer, {
      id: "footer",
      width: "100%",
      height: footerHeight,
      flexShrink: 0,
    });
    root.add(this.panel);
    root.add(this.transcript);
    root.add(this.stage);
    // The composer sits between the bounded stage and the pinned footer (the status bar): the learner
    // types here, the status bar stays put below, and the input is ALWAYS visible.
    if (options.input) {
      const submit = options.input.submit;
      this.input = new InputRenderable(renderer, {
        id: "learner-input",
        width: "100%",
        flexShrink: 0,
        placeholder: "type your answer…",
        textColor: theme.text,
        focusedBackgroundColor: "#252526",
      });
      this.input.on(InputRenderableEvents.ENTER, (value: string) => {
        const text = value.trim();
        if (text.length === 0 || !this.input) return;
        this.input.value = "";
        submit(text);
      });
      root.add(this.input);
    }
    root.add(this.footer);
    renderer.root.add(root);
  }

  // Replace the pinned footer's content (the status bar).
  setStatusBar(bar: Renderable): void {
    for (const child of this.footer.getChildren()) {
      this.footer.remove(child.id);
      child.destroyRecursively();
    }
    this.footer.add(bar);
  }

  // Mount an activity (a code question's editor) into the bounded STAGE region inside the column. The
  // input bar (and the panel, transcript, footer) stay visible — the activity lands in a clamped region
  // above the input that scrolls within if the activity is taller than the clamp. One activity at a time:
  // a second mount replaces the first, and the prior renderable is destroyed.
  mountFocus(renderable: Renderable): { id: string; renderable: Renderable } {
    // A prior stage activity yields first — focus is a takeover, not a stack. Clear (and destroy) it so
    // only the freshest activity is on the stage.
    this.clearStage();
    // Open the stage for its activity, CLAMPED to a fraction of the live viewport (read per-mount so a
    // resized terminal adapts), with a floor for tiny terminals; the ScrollBox scrolls within if the
    // activity is taller than the clamp. The ScrollBox cannot content-size itself — its scroll content
    // is min-height 100% of the viewport, so `height: "auto"` resolves to the maxHeight clamp, not the
    // activity (the live "small card lost in a 22-row void" gap) — so the stage opens AT the clamp for
    // this first frame and FITS to the activity's measured rows on the first layout pass below.
    this.stage.height = "auto";
    this.stage.maxHeight = this.stageMaxRows();
    this.stage.add(renderable);
    this.stageActivity = { id: renderable.id, renderable };
    // Fit the stage to the activity's real height (Phase 3b sharpened: content-height, not clamp-height).
    // The activity's own laid-out height IS its natural content height — the stage's scroll content never
    // constrains children — so the measure is honest, and onSizeChange re-fires on every later size change:
    // a growing editor grows the stage back (still clamped), a shrinking one gives the rows straight back
    // to the transcript. Chained after any handler the activity already owns.
    const priorOnSizeChange = renderable.onSizeChange;
    renderable.onSizeChange = () => {
      priorOnSizeChange?.call(renderable);
      this.fitStage();
    };
    renderable.focus();
    return { id: renderable.id, renderable };
  }

  // Fit the open stage to its activity's measured rows, clamped (the content-height stage). Reads the
  // activity's LAID-OUT height, so a pre-layout call (no measure yet) is a no-op — the onSizeChange wire
  // in mountFocus re-invokes it the moment the real measure lands, and again whenever it changes. Fixed
  // (numeric) height, so the transcript above can never bleed into a fitted stage, and a short card
  // reserves exactly its own rows instead of the whole clamp as dead padding below it.
  private fitStage(): void {
    const t = this.stageActivity;
    if (!t) return;
    const rows = t.renderable.height;
    if (typeof rows !== "number" || rows <= 0) return;
    this.stage.height = Math.min(rows, this.stageMaxRows());
    this.renderer.requestRender();
  }

  // The clamped stage height in rows: a fraction of the live viewport, floored for tiny
  // terminals. Read per-mount (off renderer.height) so the bound tracks a resized terminal.
  private stageMaxRows(): number {
    return Math.max(MIN_STAGE_ROWS, Math.floor(this.renderer.height * STAGE_VIEWPORT_FRACTION));
  }

  // Tear down the active stage activity. Destroys the activity renderable and empties the
  // stage (which collapses back to zero height), leaving the transcript/panel/input/footer untouched —
  // the learner is back where they left off, the input still typeable. Idempotent; a no-op when the
  // stage is empty.
  private clearStage(): void {
    const t = this.stageActivity;
    if (!t) return;
    this.stageActivity = undefined;
    this.stage.remove(t.renderable.id);
    t.renderable.destroyRecursively();
    // Collapse the empty stage back to zero height so the transcript reclaims the space (the flow-only
    // layout returns exactly).
    this.stage.height = 0;
    this.stage.maxHeight = undefined;
  }

  // Focus the learner-message footer input so a keyboard learner can type to the tutor without a
  // mouse click — opentui 0.4.1 autofocuses only on mouse-click. The host focuses it on startup and
  // cycles back to it with Tab. A no-op on a Shell with no input (a test Shell).
  focusInput(): void {
    this.input?.focus();
  }

  // Unmount the stage activity with this id (the editor of an answered code question).
  unmount(id: string): void {
    if (this.stageActivity?.id === id) this.clearStage();
  }

  // Append the learner's words to the transcript floor as a chat line ("you   › …").
  echoLearnerMessage(text: string): void {
    this.printLine({ chunks: [fg(theme.text)(text)] } as StyledText, {
      text: { chunks: [fg(theme.accent)("you   › ")] } as StyledText,
      width: 8,
    });
  }

  // Append one line of local chrome to the transcript floor (not a daemon mount: no handle, no
  // round-trip). With a `prefix` of `width` cells, the text wraps under itself, not under the prefix.
  printLine(content: StyledText, prefix?: { text: StyledText; width: number }): void {
    if (!prefix) {
      this.transcript.add(
        new TextRenderable(this.renderer, {
          wrapMode: "word",
          width: "100%",
          flexShrink: 0,
          content,
        }),
      );
    } else {
      const row = new BoxRenderable(this.renderer, {
        flexDirection: "row",
        width: "100%",
        flexShrink: 0,
      });
      row.add(
        new TextRenderable(this.renderer, {
          width: prefix.width,
          flexShrink: 0,
          content: prefix.text,
        }),
      );
      row.add(new TextRenderable(this.renderer, { wrapMode: "word", flexGrow: 1, content }));
      this.transcript.add(row);
    }
    this.renderer.requestRender();
  }

  // The composer's hint text (what kind of answer the open question wants).
  setPlaceholder(text: string): void {
    if (this.input) this.input.placeholder = text;
  }

  // Show `content` (`rows` tall) in the pinned panel on top, or collapse the panel with none. The panel
  // height is clamped to a fraction of the viewport; taller content scrolls within it.
  setPanel(content: Renderable | undefined, rows = 0): void {
    for (const child of this.panel.getChildren()) {
      this.panel.remove(child.id);
      child.destroyRecursively();
    }
    const max = Math.max(
      MIN_PANEL_ROWS,
      Math.floor(this.renderer.height * PANEL_VIEWPORT_FRACTION),
    );
    this.panel.height = content ? Math.min(rows, max) : 0;
    if (content) this.panel.add(content);
    this.renderer.requestRender();
  }

  // Show / remove the thinking line: "⠋ tutor is thinking… (Ns)" with the live usage on the right, so a
  // wait is legible. One ~1s ticker advances the clock and the spinner. Idempotent: (true) twice keeps
  // the one line and its running clock; (false) with none is a no-op. Local chrome, never a daemon mount.
  setThinking(on: boolean): void {
    if (on) {
      if (this.progressTree) return;
      this.thinkingSince = this.clock();
      this.spinnerFrame = 0;
      this.noProgressWarned = false;
      const tree = new BoxRenderable(this.renderer, {
        id: "progress-tree",
        flexDirection: "column",
        width: "100%",
        flexShrink: 0,
      });
      this.progressTree = tree;
      const header = new BoxRenderable(this.renderer, {
        id: "progress-header",
        flexDirection: "row",
        width: "100%",
        justifyContent: "space-between",
        flexShrink: 0,
      });
      this.headerClock = new TextRenderable(this.renderer, {
        flexShrink: 0,
        content: this.headerClockContent(),
      });
      this.headerUsage = new TextRenderable(this.renderer, {
        flexShrink: 0,
        content: this.headerUsageContent(),
      });
      header.add(this.headerClock);
      header.add(this.headerUsage);
      tree.add(header);
      this.transcript.add(tree);
      this.thinkingTimer = this.ticker.start(() => this.refreshThinking(), 1000);
      this.renderer.requestRender();
    } else {
      if (this.thinkingTimer !== undefined) {
        this.ticker.stop(this.thinkingTimer);
        this.thinkingTimer = undefined;
      }
      if (this.progressTree) {
        this.transcript.remove(this.progressTree.id);
        this.progressTree.destroyRecursively();
        this.progressTree = undefined;
        this.renderer.requestRender();
      }
      this.headerClock = undefined;
      this.headerUsage = undefined;
      this.liveUsage = undefined;
    }
  }

  // Restamp the thinking line's live usage cell: a compact right-aligned `↑ Nk tok · $X`, cost shown only
  // when the adapter priced the turn. The durable cumulative number stays in the footer status bar.
  // Dropped if the thinking line is not up.
  setLiveUsage(totalTokens: number, costUsd?: number): void {
    if (!this.progressTree || !this.headerUsage) return;
    this.liveUsage = { totalTokens, costUsd };
    this.headerUsage.content = this.headerUsageContent();
    this.renderer.requestRender();
  }

  private headerClockContent(): StyledText {
    const seconds = Math.max(0, Math.floor((this.clock() - this.thinkingSince) / 1000));
    return {
      chunks: [
        fg(theme.muted)(`${SPINNER_FRAMES[this.spinnerFrame]} tutor is thinking… (${seconds}s)`),
      ],
    } as StyledText;
  }

  private headerUsageContent(): StyledText {
    if (!this.liveUsage) return { chunks: [fg(theme.muted)("")] } as StyledText;
    const tok =
      this.liveUsage.totalTokens >= 1000
        ? `${(this.liveUsage.totalTokens / 1000).toFixed(1)}k`
        : `${this.liveUsage.totalTokens}`;
    const cost =
      this.liveUsage.costUsd !== undefined ? ` · $${this.liveUsage.costUsd.toFixed(2)}` : "";
    return { chunks: [fg(theme.muted)(`↑ ${tok} tok${cost}`)] } as StyledText;
  }

  // The ~1s ticker body: advance the spinner, restamp the clock and the usage, and add the watchdog line
  // once if the wait has run past NO_PROGRESS_SECONDS. A no-op if the line is already gone.
  private refreshThinking(): void {
    if (!this.progressTree) return;
    this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
    if (this.headerClock) this.headerClock.content = this.headerClockContent();
    if (this.headerUsage) this.headerUsage.content = this.headerUsageContent();
    if (!this.noProgressWarned && this.clock() - this.thinkingSince >= NO_PROGRESS_SECONDS * 1000) {
      this.noProgressWarned = true;
      this.progressTree.add(
        new TextRenderable(this.renderer, {
          wrapMode: "word",
          width: "100%",
          flexShrink: 0,
          content: { chunks: [fg(theme.wrong)(NO_PROGRESS_MESSAGE)] } as StyledText,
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
    this.setThinking(false);
    const color = level === "error" ? theme.wrong : theme.muted;
    this.printLine({ chunks: [fg(color)(text)] } as StyledText);
  }

  // Release the Shell's standing timers (the thinking ticker) on session teardown, so the
  // interval never outlives the renderer (no leaked interval). Idempotent — setThinking(false) already
  // clears the ticker on the happy path; this is the belt-and-braces clear the host calls on stop().
  destroy(): void {
    if (this.thinkingTimer !== undefined) {
      this.ticker.stop(this.thinkingTimer);
      this.thinkingTimer = undefined;
    }
  }
}

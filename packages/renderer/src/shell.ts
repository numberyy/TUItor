import {
  BoxRenderable,
  type CliRenderer,
  decodePasteBytes,
  fg,
  InputRenderable,
  InputRenderableEvents,
  type PasteEvent,
  type Renderable,
  ScrollBoxRenderable,
  type StyledText,
  TextRenderable,
} from "@opentui/core";
import type { Manifest } from "@tuitor/schemas";
import { Placement, type Scene } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { type Confirm, PasteGuard } from "./pasteGuard";
import {
  type ComponentCrash,
  type ComponentEvent,
  type GeneratedComponentModule,
  PluginHost,
} from "./plugin-host";
import type { PrefabDef } from "./prefab";
import { NEXT_PART_CUE } from "./prefabs/cue";
import { mountScene, type SceneGate } from "./scene";
import { theme } from "./theme";

// The app shell (roadmap 01; plans/03 §1): a transcript-shaped floor with a pinned footer.
// opentui's split-footer screen mode keeps real terminal scrollback above a pinned region
// — the conversation scrolls in native scrollback while the status bar stays put. That API
// is weeks old upstream, so the shell takes one flag (`screenMode`) that drops to the
// boring, robust alternate-screen mode (the whole UI in one buffer, no native scrollback),
// keeping the fallback one config flag away (a standing watch item, cross-cutting §watch).
//
// Inside either mode the layout is the "bounded stage + panel" column (the owner's locked lesson
// layout): a pinned PANEL on TOP (the Socratic lesson's skill map, set by the Lesson through
// setPanel), then a BOTTOM-ANCHORED ScrollBox TRANSCRIPT (where `flow` Artifacts and the lesson's
// lines land, and finished activities collapse to one-line summaries), then a bounded STAGE that
// hosts the active `focus` activity (fitted to its content, clamped to a fraction of the viewport
// and scrolling within if taller — never a full-screen takeover), then the always-visible
// learner-message INPUT, then the pinned FOOTER (where `pinned` Artifacts — the status bar — sit).
// The input bar is ALWAYS visible: a focus activity mounts into the stage, never hiding the column.
// `overlay` stays render-deferred (roadmap 01) — mounting one is refused plainly.
//
// The column reads BOTTOM-UP, like a chat (the lesson-layout fix from live dogfooding): transcript
// blocks hug the bottom of their region (directly above the stage and input) and the stage hugs its
// activity's real height, so narration → folded steps → the active card → the input form ONE
// connected block at the bottom of the screen, and the free space of a young session collects in
// ONE place — under the panel — where it fills naturally as the lesson grows. The old posture
// (top-aligned transcript + a stage that always reserved its full clamp) stranded a small card
// between two ~10-row voids on a 40-row terminal — "a small box lost in emptiness" (owner, live).

export type ShellMode = "split-footer" | "alternate-screen";

// The fraction of the viewport the bounded stage may occupy (Phase 3b — "bound active-activity
// height"). A focus/stage activity is clamped to this many rows (with a small floor for tiny
// terminals) and scrolls WITHIN the stage if its content is taller — so a tall editor or simulation
// never eats the whole screen, and the transcript + panel + input stay on screen above/below it.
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
  // Paste-taint confirm (roadmap 01; ADR-0020). When provided, the shell wires the terminal's
  // bracketed-paste stream through the PasteGuard: a large paste asks this confirm, and only a
  // "yes" taints the session through Dispatch. Injected so it is unit-testable with no terminal
  // (the live renderer passes a one-key overlay confirm). Absent → paste guarding is not wired
  // (e.g. the playback/test shell with no real stdin).
  onPaste?: Confirm;
  // Session recording (v0.2; asciinema). Recording is a renderer-side passive tee wired at
  // renderer construction (recording.ts teeStream over CliRendererConfig.stdout), so the Shell
  // itself does not own the stream wrap; this flag is the documented OFF switch the construction
  // site reads (`record === false` → no recorder is attached). Default-on lives at the call site,
  // not here, so a test/playback Shell with no real stdout is never recorded.
  record?: boolean;
  // The learner's composer (live-session loop design §3). When provided, the Shell adds a single-line
  // input below the stage; on Enter it clears and hands the trimmed text to `submit` (the live session
  // sends it through the Lesson). Absent → no input is wired (the playback/test Shell with no learner
  // present), keeping that Shell byte-identical to the pre-input layout.
  input?: { submit: (text: string) => void };
  // The wall clock the "thinking…" line counts elapsed seconds from (PART A). The Shell is a CLIENT,
  // not daemon/harness logic, so a wall clock for a transient indicator is allowed (ADR-0010) — but
  // the seam stays injected so the elapsed-time indicator is unit-testable (a test advances a fake
  // clock and re-renders). Defaults to Date.now at runtime.
  clock?: () => number;
  // The ~1s ticker that refreshes the elapsed-thinking count (PART A). Injected so a test fires the
  // tick on demand (deterministic, no real sleep) and asserts no leaked interval; defaults to a real
  // setInterval/clearInterval pair at runtime. `start` returns an opaque handle `stop` later clears.
  ticker?: ShellTicker;
};

// The injectable ~1s ticker for the elapsed-thinking line (PART A). `start` schedules `fn` to run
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
  private readonly mounted = new Map<string, Renderable>();
  // Live Generated Components, keyed by the host's root-box id (the id the Shell mounts and tracks them
  // under). The PluginHost registers a per-frame callback on the renderer for crash supervision (m2); on
  // unmount / stage-clear the Shell must release THAT callback (host.destroy) or it ticks forever
  // against a destroyed pane — an orphaned frame callback. Tracked here so unmount finds and tears down
  // the host, not just the renderable.
  private readonly componentHosts = new Map<string, PluginHost>();
  private readonly pasteGuard?: PasteGuard;
  // The root column the shell builds (panel + transcript + stage + input + footer). Held so the
  // persistent restricted badge and the next-part hint can be inserted in the right place.
  private readonly root: BoxRenderable;
  // The pinned PANEL region at the TOP of the column: empty (zero-height) until setPanel gives it
  // content, then held to a FIXED height clamped to a fraction of the viewport (scrolling within if
  // taller), so it never pushes the transcript off the screen and the transcript never bleeds up into it.
  private readonly panel: ScrollBoxRenderable;
  // The bounded STAGE region (Phase 3a/3b): the active `focus` activity mounts HERE — a clamped region
  // inside the column, ABOVE the input — instead of a full-terminal takeover that hid the input bar. One
  // activity at a time (focus is a takeover, not a stack). `stageActivity` holds the current focus
  // renderable's id so unmount(id) finds and clears it; the stage box scrolls within if the activity is
  // taller than its clamped height.
  private readonly stage: ScrollBoxRenderable;
  private stageActivity?: { id: string; renderable: Renderable };
  // The PERSISTENT restricted-session badge (ADR-0027; dogfood Finding 2): a one-row banner pinned at the
  // top of the chrome that stays visible — now trivially, since the column is never hidden (a focus
  // activity mounts into the bounded stage, not a full-terminal layer). Built once on the first
  // persistent notice and pinned above the panel.
  private restrictedBanner?: TextRenderable;
  // The "[n] next part →" hint beside the learner-message input (felt-stuck forward affordance), shown
  // ONLY when the active interactive activity is complete (the live driver fires the prefab's onComplete
  // edge). Lazily built + destroyed so a session with no complete activity is byte-identical to the
  // pre-hint layout — an always-present even-empty width:100% row shifts the column, exactly like the
  // restricted badge and the progress tree. Cleared on the next mount / a learner message / session move.
  private nextPartHint?: TextRenderable;
  // The thinking line: ONE BoxRenderable in the transcript floor with the elapsed clock + spinner (left)
  // and the live usage (right). Built by setThinking(true), destroyed by setThinking(false).
  private progressTree?: BoxRenderable;
  private headerClock?: TextRenderable;
  private headerUsage?: TextRenderable;
  // The latest live usage, restamped per `usage` op and re-applied on each tick.
  private liveUsage?: { totalTokens: number; costUsd?: number };
  // The spinner frame index, advanced one step per ~1s tick.
  private spinnerFrame = 0;
  // PART A — the wall-clock reading when setThinking(true) was called, so the header can show elapsed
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
    // Public so the live driver's admission runner (M2) can render a Generated Component offscreen
    // through it; the Shell still owns all mount mechanics, this only exposes the render substrate.
    readonly renderer: CliRenderer,
    private readonly client: DispatchClient,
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
    this.root = root;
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
    // The bounded STAGE (Phase 3a/3b): the active focus activity lands here, clamped to a fraction of
    // the viewport (set per-mount) and scrolling within if taller — never the whole screen. flexShrink:0
    // so the clamp holds. It starts COLLAPSED (height 0) so a flow-only session's layout is byte-for-byte
    // unchanged — only a focus mount expands it (mountFocus sets height:auto + the maxHeight clamp), and
    // clearStage collapses it back. Sits BELOW the transcript and ABOVE the input, so the input bar is
    // always visible.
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
    // types here, the status bar stays put below, and the input is ALWAYS visible (even with a focus
    // activity on the stage above it). Wired only for the live Shell, so the playback/test Shell layout
    // is unchanged.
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
        // The learner moved on, so the [n] next-part hint of the last activity goes.
        this.setNextPartHint(false);
        submit(text);
      });
      root.add(this.input);
    }
    root.add(this.footer);
    renderer.root.add(root);

    // Wire the bracketed-paste stream to the taint guard. opentui frames each paste into a
    // PasteEvent off the renderer's keyInput; we accumulate its bytes and flush so the guard
    // measures the whole paste (a chunk-split paste is measured as one buffer, never per
    // fragment). The Dispatch taint call lives in the guard; the shell only feeds it bytes.
    if (options.onPaste) {
      this.pasteGuard = new PasteGuard(this.client, options.onPaste);
      renderer.keyInput.on("paste", (e: PasteEvent) => {
        this.pasteGuard?.append(decodePasteBytes(e.bytes));
        void this.pasteGuard?.flush();
      });
    }
  }

  // Mount an Artifact via its Prefab into the placement region. `flow` appends to the transcript
  // floor; `pinned` replaces the footer's content (one pinned status bar at a time); `focus` mounts
  // into the bounded STAGE (Phase 3a — a clamped region inside the column, above the always-visible
  // input, restored on unmount). `overlay` alone stays render-deferred — mounting one is refused
  // plainly (the ladder lands somewhere useful).
  mount<P>(
    def: PrefabDef<P>,
    props: P,
    placement: Placement = "flow",
    // The explicit-continue seam (G10/G11): the live driver wires this for an exploratory prefab so it
    // can emit a widget_continue wake on the learner's explicit continue (the driver owns the handle +
    // clock the event needs). Absent on a non-live mount — the widget renders, only the wake is inert.
    onContinue?: () => void,
    // The revisit seam (G13/I3): the live driver wires this for the overview-map so the learner can
    // re-open a prior Concept (which wakes the agent). Absent on a non-live mount — the map renders, only
    // the revisit is inert.
    onRevisit?: (concept: string) => void,
    // The completion-edge seam (felt-stuck forward affordance): the live driver wires this for a graded
    // prefab so it can tell the host it reached its terminal state, and the host surfaces the [n]
    // next-part hint by the input. Absent on a non-live mount — the widget still completes, the hint inert.
    onComplete?: () => void,
  ): { id: string; renderable: Renderable } {
    Placement.parse(placement);
    const renderable = def.mount({
      ctx: this.renderer,
      props,
      client: this.client,
      onContinue,
      onRevisit,
      onComplete,
    });
    return this.place(renderable, placement);
  }

  // Place a built renderable into its placement region. Shared by `mount` and `mountComponent` so the
  // flow/pinned/focus routing (and the overlay deferral) lives in one place. `focus` hands off to
  // mountFocus (the bounded stage); flow appends; pinned replaces the footer's content.
  private place(
    renderable: Renderable,
    placement: Placement,
  ): { id: string; renderable: Renderable } {
    if (placement === "flow") {
      this.transcript.add(renderable);
    } else if (placement === "pinned") {
      for (const child of this.footer.getChildren()) this.footer.remove(child.id);
      this.footer.add(renderable);
    } else if (placement === "focus") {
      return this.mountFocus(renderable);
    } else {
      renderable.destroyRecursively();
      throw new Error(`placement ${placement} is render-deferred in v0.1`);
    }
    this.mounted.set(renderable.id, renderable);
    return { id: renderable.id, renderable };
  }

  // The `focus` placement (CONTEXT: Placement focus; Phase 3a — "bounded stage"): mount the activity
  // into the bounded STAGE region inside the column, NOT a full-terminal takeover. The input bar (and
  // the panel, transcript, footer) stay visible — the activity lands in a clamped region above the
  // input that scrolls within if the activity is taller than the clamp (Phase 3b). One activity at a
  // time (a second focus mount replaces the first — a takeover, not a stack); the prior renderable is
  // destroyed when displaced. The stage height is clamped per-mount to a fraction of the viewport so a
  // tall editor/simulation never eats the screen. The renderer owns geometry; the Canvas (daemon) stays
  // policy/state and simply records the `focus` placement.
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
    this.mounted.set(renderable.id, renderable);
    // Fit the stage to the activity's real height (Phase 3b sharpened: content-height, not clamp-height).
    // The activity's own laid-out height IS its natural content height — the stage's scroll content never
    // constrains children — so the measure is honest, and onSizeChange re-fires on every later size change:
    // a worked example that reveals more steps grows the stage back (still clamped), a shrinking one gives
    // the rows straight back to the transcript. Chained after any handler the activity already owns (none
    // of today's prefab/PluginHost roots set one, but a future one must not be silently clobbered).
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

  // The clamped stage height in rows (Phase 3b): a fraction of the live viewport, floored for tiny
  // terminals. Read per-mount (off renderer.height) so the bound tracks a resized terminal.
  private stageMaxRows(): number {
    return Math.max(MIN_STAGE_ROWS, Math.floor(this.renderer.height * STAGE_VIEWPORT_FRACTION));
  }

  // Tear down the active stage activity (Phase 3a). Destroys the activity renderable and empties the
  // stage (which collapses back to zero height), leaving the transcript/panel/input/footer untouched —
  // the learner is back where they left off, the input still typeable. Idempotent; a no-op when the
  // stage is empty.
  private clearStage(): void {
    const t = this.stageActivity;
    if (!t) return;
    this.stageActivity = undefined;
    this.mounted.delete(t.id);
    // A stage-placed Generated Component's PluginHost frame callback must be released before its pane is
    // destroyed (m2) — otherwise the supervisor ticks forever against the torn-down activity.
    this.releaseComponentHost(t.id);
    this.stage.remove(t.renderable.id);
    t.renderable.destroyRecursively();
    // Collapse the empty stage back to zero height so the transcript reclaims the space (the flow-only
    // layout returns exactly).
    this.stage.height = 0;
    this.stage.maxHeight = undefined;
  }

  // Mount a `scene` Artifact live: a SceneRenderable whose step advances round-trip through
  // Dispatch (the daemon enforces the gate, ADR-0005). Invariant: a gated Scene MUST carry a
  // SceneGate here — mounting one without it would silently fold past its gates (the renderer-
  // local replay path, scene.ts mountScene), a pedagogy-in-protocol hole in a live mount, so it
  // throws. That no-gate path is for deterministic replay/test fixtures only and is unreachable
  // from the live shell by construction.
  mountScene(
    scene: Scene,
    gate?: SceneGate,
    restoreStep?: number,
    placement: Placement = "flow",
  ): { id: string; renderable: Renderable } {
    Placement.parse(placement);
    if (placement === "overlay") {
      throw new Error(`placement ${placement} is render-deferred in v0.1`);
    }
    if (!gate && (scene.steps ?? []).some((s) => s.gate)) {
      throw new Error("a gated Scene must be mounted with a SceneGate (no live un-gated walk)");
    }
    const renderable = mountScene(this.renderer, scene, gate, restoreStep);
    return this.place(renderable, placement);
  }

  // Mount a Generated Component the PluginHost has already loaded and is supervising (v0.3 prereqs
  // §2/§8). The PluginHost owns the load and the crash supervision (it dynamic-imported the source
  // only after the daemon cleared the mount at Dispatch, and it swaps the Floor into its own pane on
  // a crash); the Shell only places the host's stable `.root` box, reusing the same placement seam as
  // a Prefab. A crash never re-maps the handle here — the host replaces the pane's contents in place,
  // so this `.root` stays put. Only `overlay` is render-deferred at this layer; `focus` mounts onto the
  // bounded stage via place→mountFocus (the stage Generated Component). The host is tracked by its root
  // id so unmount/clearStage releases its frame callback (m2) — an unmounted component must not keep
  // ticking against a destroyed pane.
  mountComponent(
    host: PluginHost,
    placement: Placement = "flow",
  ): { id: string; renderable: Renderable } {
    Placement.parse(placement);
    if (placement === "overlay") {
      host.destroy();
      throw new Error(`placement ${placement} is render-deferred in v0.1`);
    }
    // flow/pinned/focus all route through `place` over the host's stable root box. `focus` mounts the
    // component onto the bounded stage (a simulation in a clamped region, not a full-terminal takeover);
    // the crash supervisor still swaps the Floor into `host.root` in place, so a crash on the stage
    // floors the activity without re-mapping the handle.
    const placed = this.place(host.root, placement);
    this.componentHosts.set(placed.id, host);
    return placed;
  }

  // Build a PluginHost for a Generated Component and mount it (M5; v0.3 prereqs §2/§8). The Shell owns
  // the renderer, so the host construction lives here — the daemon already cleared the mount at Dispatch
  // (the live driver only reaches this past the rung/taint gate). `report`/`sink`/`load` are the
  // PluginHost seams the live driver wires: `report` emits a component_crash event (so the traceback
  // reaches the agent's next Digest), `sink` forwards declared events, `load` dynamic-imports the source.
  // Returns the host so the caller can run admission gates against it (M2) before/after mount.
  async mountGeneratedComponent(
    component: {
      name: string;
      version: string;
      source: string;
      manifest: Manifest;
      // Instance props off the mount artifact — frozen into host.props by the PluginHost. Absent →
      // {} (the pre-props mounts render exactly as before).
      props?: Record<string, unknown>;
    },
    placement: Placement = "flow",
    seams: {
      handle: string;
      report: (crash: ComponentCrash) => void;
      sink: (event: ComponentEvent) => void;
      load: (source: string) => Promise<GeneratedComponentModule>;
    },
  ): Promise<{ id: string; renderable: Renderable; host: PluginHost }> {
    const host = await PluginHost.mount(this.renderer, component, {
      handle: seams.handle,
      sink: seams.sink,
      report: seams.report,
      load: seams.load,
      props: component.props,
    });
    const placed = this.mountComponent(host, placement);
    return { ...placed, host };
  }

  // Focus a mounted Artifact so its key handling receives input. The transcript's most
  // recent interactive block is the natural focus target; the driver/host decides when.
  focus(id: string): void {
    const r = this.mounted.get(id);
    if (r) r.focus();
  }

  // Focus the learner-message footer input so a keyboard learner can type to the tutor without a
  // mouse click (F-FOCUS) — opentui 0.4.1 autofocuses only on mouse-click. The host focuses it on
  // startup and cycles back to it with Tab. A no-op on a Shell with no input (playback/test).
  focusInput(): void {
    this.input?.focus();
  }

  unmount(id: string): void {
    // Unmounting the active stage activity clears the stage (the renderable is destroyed there),
    // collapsing it back to zero height — never a bare destroy that would orphan the stage tracking.
    if (this.stageActivity?.id === id) {
      this.clearStage();
      return;
    }
    const r = this.mounted.get(id);
    if (!r) return;
    // A Generated Component's PluginHost holds a per-frame supervision callback on the renderer (m2):
    // destroy() releases it (and the pane). Without this the tick keeps firing against a torn-down
    // pane — an orphaned frame callback. destroyRecursively below then drops the box itself.
    this.releaseComponentHost(id);
    r.destroyRecursively();
    this.mounted.delete(id);
  }

  // Release a tracked Generated Component's PluginHost (m2): tear down its frame callback so it stops
  // ticking, then forget it. A no-op for a renderable that is not a Generated Component.
  private releaseComponentHost(id: string): void {
    const host = this.componentHosts.get(id);
    if (!host) return;
    host.destroy();
    this.componentHosts.delete(id);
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

  // Collapse a finished flow activity to a one-line transcript summary (Phase 3d — "completed steps
  // collapse to one-line summaries", the linked-not-endless-scroll structure). Destroys the mounted
  // renderable for `id` and drops a single dim "✓ <summary>" line where it sat, so the transcript reads
  // as a compact history of finished steps rather than a stack of full-size widgets. A no-op for an
  // unknown id (already gone) or the stage activity (the stage is cleared on its own next-open). The
  // caller (the live driver, on closeActivity / next-open) owns WHICH handle is the just-finished
  // activity and a short human summary; the shell owns the compaction. Returns true when it collapsed
  // something (a test/host reads it).
  collapseActivity(id: string, summary: string): boolean {
    // A bounded-STAGE (focus) activity: it lives in the stage, not the transcript, so fold it by appending
    // its one-line summary to the END of the transcript and freeing the stage — a finished focus step reads
    // as a compact history entry and the active slot is clear for the next one. (The fold trigger now
    // bridges placements, so a flow step landing after a stage step folds that stage step here, instead of
    // leaving it squatting in the stage — the live mixed-placement gap.)
    if (this.stageActivity?.id === id) {
      this.transcript.add(this.foldLine(summary));
      this.clearStage();
      this.renderer.requestRender();
      return true;
    }
    const r = this.mounted.get(id);
    if (!r) return false;
    // Replace the widget IN PLACE: insert the summary line where the widget sits, then drop the widget,
    // so finished steps keep their transcript order (a compact, scrollable history).
    this.transcript.insertBefore(this.foldLine(summary), r);
    this.releaseComponentHost(id);
    this.transcript.remove(r.id);
    r.destroyRecursively();
    this.mounted.delete(id);
    this.renderer.requestRender();
    return true;
  }

  // The dim "✓ <summary>" line a folded teaching step leaves behind in the transcript (Phase 3d).
  private foldLine(summary: string): TextRenderable {
    return new TextRenderable(this.renderer, {
      wrapMode: "word",
      width: "100%",
      flexShrink: 0,
      content: { chunks: [fg(theme.muted)(`✓ ${summary}`)] } as StyledText,
    });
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

  // A TRANSIENT system line in the transcript (PART B): the daemon pushed a notice straight to the live
  // canvas sink (never Canvas state, so a re-attach never replays it) — today the agent supervisor
  // giving up after a crash loop, so the learner sees an actionable error instead of an eternal
  // "thinking…". Clears the thinking line first (the wait is over, badly), then appends the line: red
  // (theme.wrong) for an error, dim (theme.muted) for info. Local chrome, never a daemon mount, no
  // round-trip — it just reports the happening.
  showNotice(text: string, level: "error" | "info"): void {
    this.setThinking(false);
    const color = level === "error" ? theme.wrong : theme.muted;
    this.printLine({ chunks: [fg(color)(text)] } as StyledText);
  }

  // A PERSISTENT notice (dogfood Finding 2; ADR-0027): pin a one-row badge at the very top of the
  // column that STAYS visible. The RESTRICTED indicator uses this so the learner always sees that custom
  // widgets are paused. With the bounded-stage layout the column is never hidden (a focus activity
  // mounts into the stage, not a full-terminal layer), so the badge simply lives above the panel and is
  // visible in every state — no reparenting needed. Built once and re-stamped on a repeat notice
  // (idempotent — the daemon re-emits it on late attach). The thinking line is untouched (standing
  // chrome, not a wait).
  showPersistentNotice(text: string, level: "error" | "info"): void {
    const color = level === "error" ? theme.wrong : theme.muted;
    const content = { chunks: [fg(color)(text)] } as StyledText;
    if (this.restrictedBanner) {
      this.restrictedBanner.content = content;
      return;
    }
    this.restrictedBanner = new TextRenderable(this.renderer, {
      id: "restricted-banner",
      wrapMode: "word",
      width: "100%",
      flexShrink: 0,
      content,
    });
    // Pin it above the panel (the topmost column child), so it sits at the very top in every state.
    this.root.insertBefore(this.restrictedBanner, this.panel);
  }

  // Show/clear the "[n] next part →" hint beside the learner-message input (felt-stuck forward
  // affordance). Surfaced ONLY when the active interactive activity is complete (the live driver fires
  // the prefab's onComplete edge); cleared on the next mount / a learner message / session move. Lazily
  // built + destroyed so a session with no complete activity is byte-identical to the pre-hint layout (an
  // always-present row shifts it). A Shell with no input (playback/test) is a no-op — there is no message
  // bar to annotate. Idempotent: (true) twice keeps the one hint, (false) with none clears nothing.
  setNextPartHint(on: boolean): void {
    if (on) {
      if (!this.input || this.nextPartHint) return;
      this.nextPartHint = new TextRenderable(this.renderer, {
        id: "next-part-hint",
        width: "100%",
        flexShrink: 0,
        content: { chunks: [fg(theme.muted)(`${NEXT_PART_CUE} →`)] } as StyledText,
      });
      // Sit just under the input, above the pinned status bar (footer).
      this.root.insertBefore(this.nextPartHint, this.footer);
    } else {
      if (!this.nextPartHint) return;
      this.root.remove(this.nextPartHint.id);
      this.nextPartHint.destroyRecursively();
      this.nextPartHint = undefined;
    }
    this.renderer.requestRender();
  }

  // Release the Shell's standing timers (PART A: the thinking ticker) on session teardown, so the
  // interval never outlives the renderer (no leaked interval). Idempotent — setThinking(false) already
  // clears the ticker on the happy path; this is the belt-and-braces clear the host calls on stop().
  destroy(): void {
    if (this.thinkingTimer !== undefined) {
      this.ticker.stop(this.thinkingTimer);
      this.thinkingTimer = undefined;
    }
  }
}

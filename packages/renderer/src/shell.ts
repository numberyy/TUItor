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
import { MESSAGE_TUTOR_HINT } from "./prefabs/cue";
import { mountScene, type SceneGate } from "./scene";
import { theme } from "./theme";

// The app shell (roadmap 01; plans/03 §1): a transcript-shaped floor with a pinned footer.
// opentui's split-footer screen mode keeps real terminal scrollback above a pinned region
// — the conversation scrolls in native scrollback while the status bar stays put. That API
// is weeks old upstream, so the shell takes one flag (`screenMode`) that drops to the
// boring, robust alternate-screen mode (the whole UI in one buffer, no native scrollback),
// keeping the fallback one config flag away (a standing watch item, cross-cutting §watch).
//
// Inside either mode the layout is the same column: a sticky-to-bottom ScrollBox transcript
// (where `flow` Artifacts land as blocks) over a pinned footer (where `pinned` Artifacts —
// the status bar — sit). `overlay` and `focus` placements are in the schema but their
// rendering is deferred to v0.3 (roadmap 01); the shell refuses them plainly for now.

export type ShellMode = "split-footer" | "alternate-screen";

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
  // The learner-message footer input (live-session loop design §3). When provided, the Shell adds a
  // single-line input below the transcript; on Enter it emits a `learner_message` event through the
  // DispatchClient (the only event that wakes the agent immediately, doc 6 §4) and clears. The
  // event's `atMs` is stamped from this injected clock — the renderer is a client, so a clock is
  // injected for byte-stable tests (ADR-0010 allows a client wall clock, but the seam stays injected
  // so a recorded session replays identically). Absent → no input is wired (the playback/test Shell
  // with no learner present), keeping that Shell byte-identical to the pre-input layout.
  input?: { clock: () => number };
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

// How many trailing lines of the reasoning trace the thinking display keeps (THINKING-TRACES): the
// last few, never the whole dump — the trace is a glimpse of the model thinking, not a transcript. The
// daemon already pushed the full accumulated text; bounding it here keeps the dim block from growing
// past a few lines under the thinking indicator.
const TRACE_TAIL_LINES = 4;

// Bound a reasoning trace to its last few non-empty lines (THINKING-TRACES). Splits on newlines, drops
// blank lines, and keeps the tail — so the dim block under the thinking line stays a glimpse, never the
// whole reasoning dump.
function boundTrace(text: string): string {
  return text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0)
    .slice(-TRACE_TAIL_LINES)
    .join("\n");
}

// The braille spinner cycled on the active tool row + the header glyph (progress-UX design §3/§5). Advanced
// one frame per ~1s ticker tick (the same injected ticker that re-stamps the elapsed clock), so the whole
// tree animates off ONE tick — no side timer (the tick-driven-repaint, anti-tearing rule, ADR-0010 intact).
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class Shell {
  readonly transcript: ScrollBoxRenderable;
  readonly footer: BoxRenderable;
  // The learner-message input, present only when `options.input` was given (the live Shell). Public
  // so a test can drive it (focus + submit) and assert the emitted event.
  readonly input?: InputRenderable;
  private readonly mounted = new Map<string, Renderable>();
  // Live Generated Components, keyed by the host's root-box id (the id the Shell mounts and tracks them
  // under). The PluginHost registers a per-frame callback on the renderer for crash supervision (m2); on
  // unmount / focus-restore the Shell must release THAT callback (host.destroy) or it ticks forever
  // against a destroyed pane — an orphaned frame callback. Tracked here so unmount finds and tears down
  // the host, not just the renderable.
  private readonly componentHosts = new Map<string, PluginHost>();
  private readonly pasteGuard?: PasteGuard;
  // The root column the shell builds (transcript + input + footer). Held so the `focus` placement can
  // hide the whole conversation chrome behind a full-terminal takeover and restore it on unmount.
  private readonly root: BoxRenderable;
  // The active `focus` takeover, if any (v0.3 prereqs §7): the full-terminal layer over the
  // conversation chrome. One at a time — `focus` is a takeover, not a stack. Cleared on unmount, which
  // restores the conversation column. Holds the focus renderable's id so unmount(id) finds and restores it.
  private focusTakeover?: { id: string; layer: BoxRenderable; renderable: Renderable };
  // The PERSISTENT restricted-session badge (ADR-0027; dogfood Finding 2): a one-row banner pinned at the
  // top of the chrome that stays visible across a focus-placement takeover — a focus lesson hides the
  // transcript, where a one-shot notice line would land invisibly, so the learner never saw that custom
  // widgets were paused. The banner is REPARENTED into the focus layer on takeover and back to the shell
  // column on restore, so it shows in BOTH modes. Built once on the first persistent notice.
  private restrictedBanner?: TextRenderable;
  // The PERSISTENT focus-layer footer hint (G10/I1): a full-terminal `focus` lesson HIDES the shell
  // column, taking the learner-message input ("message your tutor…") off screen — so a focused learner
  // could neither see how to reach the tutor nor know the Tab cycle exists. This one-row hint is pinned
  // at the BOTTOM of the focus layer for exactly that takeover, always showing "[tab] message tutor" so
  // the affordance stays reachable+discoverable at any depth (the host owns the Tab cycle itself; this
  // is its visible half). Built on mountFocus, destroyed with the layer on restore — it belongs to the
  // takeover, not the shell column (in flow/pinned the real input is on screen, so no hint is needed).
  private focusHint?: TextRenderable;
  // The progress tree (progress-UX design §5): ONE BoxRenderable in the transcript floor that owns the
  // whole "tutor is thinking…" surface — header (clock + live usage), tool rows, the reasoning trace, and
  // the streaming prose tail. Built lazily by setThinking(true); setThinking(false) destroyRecursively-s
  // the entire tree (so the first applyMount, which calls setThinking(false), wipes it in the same frame —
  // ZERO residue beside the mounted lesson). The three contrast tiers (dim rows, dim trace, BRIGHT prose)
  // are the anti-distraction engine while it is up; destruction-on-mount is the engine once it is not.
  private progressTree?: BoxRenderable;
  // The header's two cells: the elapsed clock + spinner (left, dim) and the live in-flight usage (right).
  private headerClock?: TextRenderable;
  private headerUsage?: TextRenderable;
  // THINKING-TRACES: the dim, bounded reasoning trace, reparented under the active tool row inside the
  // tree. Shares the tree's lifecycle — gone when the tree is destroyed.
  private thinkingTrace?: TextRenderable;
  // The streaming prose tail — the tutor's final answer streaming token-by-token as the ONE full-contrast
  // region, with a caret. Replaced by the journaled markdown card on the turn's mount (the tree is
  // destroyed first, so the two never coexist).
  private proseTail?: TextRenderable;
  // One tool row per correlation `id`: `tool` start adds/locates a row, `tool` end mutates it in place
  // (never stacks a second row); a finished row stays visible (failures included).
  private readonly toolRows = new Map<string, TextRenderable>();
  // The start op of each currently ACTIVE (not-yet-ended) tool, keyed by id. Drives the spinner: only
  // active rows animate, and re-stamping uses the stored name/summary so a tick repaint stays faithful.
  private readonly activeTools = new Map<string, { id: string; name: string; summary?: string }>();
  // The latest live usage, restamped per `usage` op (never a per-token counter) and re-applied on each
  // tick so the header cell stays put through the clock refresh. Undefined until the first usage op.
  private liveUsage?: { totalTokens: number; costUsd?: number };
  // The spinner frame index, advanced one step per ~1s tick (the same tick that re-stamps the clock).
  private spinnerFrame = 0;
  // PART A — the wall-clock reading when setThinking(true) was called, so the header can show elapsed
  // seconds, and the ~1s ticker that refreshes it. Both cleared by setThinking(false) AND destroy()
  // so the interval never leaks past the tree it updates.
  private thinkingSince = 0;
  private thinkingTimer?: unknown;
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
    // Top-aligned with sticky scroll: blocks fill the floor from the top and the view
    // follows new content as it grows. (opentui's `stickyStart: "bottom"` pushes short
    // content out of view — a weeks-old-API rough edge, cross-cutting §watch — so the
    // transcript keeps the boring, correct top alignment.)
    this.transcript = new ScrollBoxRenderable(renderer, {
      id: "transcript",
      flexGrow: 1,
      width: "100%",
      stickyScroll: true,
      scrollY: true,
    });
    this.footer = new BoxRenderable(renderer, {
      id: "footer",
      width: "100%",
      height: footerHeight,
      flexShrink: 0,
    });
    root.add(this.transcript);
    // The learner-message input sits between the scrolling transcript and the pinned footer (the
    // status bar): the learner types here, the status bar stays put below. Wired only when a clock
    // was injected (the live Shell) so the playback/test Shell layout is unchanged. On Enter it
    // emits a learner_message — the only event that wakes the agent immediately — then clears.
    if (options.input) {
      this.input = new InputRenderable(renderer, {
        id: "learner-input",
        width: "100%",
        flexShrink: 0,
        placeholder: "message your tutor…",
        textColor: theme.text,
        focusedBackgroundColor: "#252526",
      });
      this.input.on(InputRenderableEvents.ENTER, (value: string) => {
        this.submitLearnerMessage(value, options.input?.clock() ?? 0);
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
  // floor; `pinned` replaces the footer's content (one pinned status bar at a time); `focus` takes the
  // whole terminal (v0.3 prereqs §7 — the full-terminal takeover, restored on unmount). `overlay`
  // alone stays render-deferred — mounting one is refused plainly (the ladder lands somewhere useful).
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
  ): { id: string; renderable: Renderable } {
    Placement.parse(placement);
    const renderable = def.mount({
      ctx: this.renderer,
      props,
      client: this.client,
      onContinue,
      onRevisit,
    });
    return this.place(renderable, placement);
  }

  // Place a built renderable into its placement region. Shared by `mount` and `mountComponent` so the
  // flow/pinned/focus routing (and the overlay deferral) lives in one place. `focus` hands off to
  // mountFocus (the full-terminal takeover); flow appends; pinned replaces the footer's content.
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

  // The `focus` placement (CONTEXT: Placement focus; v0.3 prereqs §7): a full-terminal takeover. Hide
  // the conversation chrome (transcript + input + footer) behind a full-screen layer holding just this
  // renderable, so a full-screen simulation owns the whole terminal. One takeover at a time — a second
  // focus mount restores the first. The chrome is HIDDEN, never destroyed, so unmount restores the exact
  // conversation state (scrollback, footer, input) the learner left. The renderer owns geometry; the
  // Canvas (daemon) stays policy/state and simply records the `focus` placement.
  mountFocus(renderable: Renderable): { id: string; renderable: Renderable } {
    // A prior takeover yields first — focus is a takeover, not a stack.
    if (this.focusTakeover) this.restoreFromFocus();
    this.root.visible = false;
    const layer = new BoxRenderable(this.renderer, {
      id: `focus-${renderable.id}`,
      flexDirection: "column",
      width: "100%",
      height: "100%",
    });
    // The lesson grows to fill the column so the "[tab] message tutor" hint below it is pinned to the
    // BOTTOM of the takeover (not floating right under the lesson's natural height): a column child with
    // flexGrow:1 takes the slack, pushing the flexShrink:0 hint to the floor. Without this the hint sat
    // mid-screen and the comment below over-promised the layout.
    renderable.flexGrow = 1;
    layer.add(renderable);
    // The persistent RESTRICTED badge follows the takeover so it stays visible in the full-screen lesson
    // (dogfood Finding 2): move it from the hidden shell column into the focus layer, pinned at the top.
    if (this.restrictedBanner) {
      this.root.remove(this.restrictedBanner.id);
      layer.insertBefore(this.restrictedBanner, renderable);
    }
    // The persistent focus-layer footer hint (G10/I1): the takeover hid the learner-message input, so
    // pin "[tab] message tutor" at the BOTTOM of the focus layer — the affordance stays discoverable
    // even in a full-screen lesson. Created per takeover (the lesson `renderable` grows into the space
    // above it via flexGrow on the layer column); destroyed with the layer on restore.
    this.focusHint = new TextRenderable(this.renderer, {
      id: "focus-hint",
      width: "100%",
      flexShrink: 0,
      content: { chunks: [fg(theme.muted)(MESSAGE_TUTOR_HINT)] } as StyledText,
    });
    layer.add(this.focusHint);
    this.renderer.root.add(layer);
    this.focusTakeover = { id: renderable.id, layer, renderable };
    this.mounted.set(renderable.id, renderable);
    renderable.focus();
    return { id: renderable.id, renderable };
  }

  // Tear down the active focus takeover and restore the conversation chrome. Destroys the full-screen
  // layer (and the renderable inside it) and makes the shell column visible again — the learner is back
  // exactly where they left off. Idempotent; a no-op when no takeover is active.
  private restoreFromFocus(): void {
    const t = this.focusTakeover;
    if (!t) return;
    this.focusTakeover = undefined;
    this.mounted.delete(t.id);
    // A focus-placed Generated Component's PluginHost frame callback must be released before its pane is
    // destroyed (m2) — otherwise the supervisor ticks forever against the torn-down focus layer.
    this.releaseComponentHost(t.id);
    // Rescue the persistent RESTRICTED badge from the layer BEFORE it is destroyed, and pin it back atop
    // the restored shell column so the indicator survives the round-trip out of focus.
    if (this.restrictedBanner && t.layer.getRenderable(this.restrictedBanner.id)) {
      t.layer.remove(this.restrictedBanner.id);
      this.root.insertBefore(this.restrictedBanner, this.transcript);
    }
    // The focus-layer footer hint belongs to the takeover (G10/I1) — it is inside t.layer, so the
    // destroyRecursively below tears it down; drop the reference so no stale handle survives.
    this.focusHint = undefined;
    this.renderer.root.remove(t.layer.id);
    t.layer.destroyRecursively();
    this.root.visible = true;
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
  // so this `.root` stays put. Only `overlay` is render-deferred at this layer; `focus` takes over via
  // place→mountFocus (the full-terminal Generated Component). The host is tracked by its root id so
  // unmount/restoreFromFocus releases its frame callback (m2) — an unmounted component must not keep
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
    // flow/pinned/focus all route through `place` over the host's stable root box. `focus` is the
    // natural home of a full-screen Generated Component (a simulation that owns the whole terminal);
    // the crash supervisor still swaps the Floor into `host.root` in place, so a crash mid-takeover
    // floors the focus layer without re-mapping the handle.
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
    component: { name: string; version: string; source: string; manifest: Manifest },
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
    // Unmounting the active focus takeover restores the conversation chrome (the renderable is
    // destroyed with its layer there), never a bare destroy that would leave the chrome hidden.
    if (this.focusTakeover?.id === id) {
      this.restoreFromFocus();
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

  // Emit the learner's footer message as a `learner_message` event through Dispatch — the wake the
  // agent gets immediately (doc 6 §4). A blank submit is a no-op (no empty wake). The text is the
  // raw learner input: it taints nothing by itself (taint is the paste path, ADR-0020); the event
  // only feeds the EventDigest. Fire-and-forget like the prefab calls, but a rejected emit surfaces
  // loudly through the unhandled rejection rather than being swallowed — the renderer never grades
  // or moves protocol state here, it just reports the happening. The input clears after a submit.
  private submitLearnerMessage(text: string, atMs: number): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    if (this.input) this.input.value = "";
    // Echo the learner's message into the transcript so the conversation is visible from their side.
    // The agent's prose mounts as a markdown card (main.ts); without this the learner's own turns
    // never appeared on screen — the chat looked one-sided.
    this.echoLearnerMessage(trimmed);
    void this.client.call({
      method: "emitEvent",
      params: { event: { kind: "learner_message", atMs, text: trimmed } },
    });
    // The agent's turn is slow; show a thinking line so the screen isn't blank until it mounts.
    this.setThinking(true);
  }

  // Append the learner's own message to the transcript floor as a chat line ("you › …"). A plain
  // TextRenderable in the scrolling transcript, styled via the theme — not a daemon mount, so it
  // carries no handle and never round-trips; it is the local echo of what the learner just sent.
  // Public so the CLI can echo the opening seed ("Teach me <topic>"), which is emitted over the socket
  // rather than typed through the footer (so the first turn is two-sided too).
  echoLearnerMessage(text: string): void {
    const line = new TextRenderable(this.renderer, {
      wrapMode: "word",
      width: "100%",
      flexShrink: 0,
      content: { chunks: [fg(theme.accent)("you › "), fg(theme.text)(text)] } as StyledText,
    });
    this.transcript.add(line);
  }

  // Build / tear down the progress tree (progress-UX design §5). setThinking(true) builds the tree in the
  // transcript floor so the learner isn't staring at a blank screen during the agent's slow first turn
  // (~120-150s reads as a hang); the header counts elapsed seconds up from setThinking(true) so the wait is
  // LEGIBLE, and one ~1s ticker advances the clock AND the braille spinner together. setThinking(false)
  // destroyRecursively-s the WHOLE tree (header, tool rows, trace, prose tail) and clears the row maps —
  // and since the first applyMount calls setThinking(false), the first mount wipes the entire surface in
  // the same frame (ZERO residue beside the lesson). Idempotent: (true) twice keeps the one tree and its
  // running clock; (false) with none is a no-op and clears the ticker (no leak). Local chrome, never a
  // daemon mount.
  setThinking(on: boolean): void {
    if (on) {
      if (this.progressTree) return;
      this.thinkingSince = this.clock();
      this.spinnerFrame = 0;
      const tree = new BoxRenderable(this.renderer, {
        id: "progress-tree",
        flexDirection: "column",
        width: "100%",
        flexShrink: 0,
      });
      this.progressTree = tree;
      // The header row: clock + spinner on the left (dim), the live usage cell on the right. A row box
      // with space-between so the volatile usage number sits right-aligned (the eye learns to ignore it).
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
      // One ~1s ticker advances clock + spinner + usage together. requestRender so a frame with no other
      // change still repaints the growing count. Cleared on setThinking(false) and destroy() — never leaked.
      this.thinkingTimer = this.ticker.start(() => this.refreshThinking(), 1000);
    } else {
      if (this.thinkingTimer !== undefined) {
        this.ticker.stop(this.thinkingTimer);
        this.thinkingTimer = undefined;
      }
      // Destroy the WHOLE tree — this is the redundancy principle realized in one teardown: header, tool
      // rows, trace, and prose tail all vanish in the same frame the first mount lands. Clear every child
      // handle so a later op rebuilds from scratch, never references a destroyed renderable.
      if (this.progressTree) {
        this.transcript.remove(this.progressTree.id);
        this.progressTree.destroyRecursively();
        this.progressTree = undefined;
      }
      this.headerClock = undefined;
      this.headerUsage = undefined;
      this.thinkingTrace = undefined;
      this.proseTail = undefined;
      this.toolRows.clear();
      this.activeTools.clear();
      this.liveUsage = undefined;
    }
  }

  // One tool row inside the tree (progress-UX design §3): `⏺ name(summary)` then a right-side glyph. A
  // `start` adds (or re-locates) the row and marks the id active (⠹ spinner, advanced by the ticker); an
  // `end` mutates the SAME row in place — never a second row — stamping ✔ {ms}s (theme.correct) or ✖
  // (theme.wrong). A finished row stays visible (failures included). Dropped if the tree is not up (the
  // wait already ended): a tool ping never resurrects a torn-down tree. Dim (theme.muted) — tier one of
  // the contrast ladder.
  showToolActivity(op: {
    phase: "start" | "end";
    id: string;
    name: string;
    summary?: string;
    ok?: boolean;
    ms?: number;
  }): void {
    if (!this.progressTree) return;
    if (op.phase === "start") {
      this.activeTools.set(op.id, { id: op.id, name: op.name, summary: op.summary });
      let row = this.toolRows.get(op.id);
      if (!row) {
        row = new TextRenderable(this.renderer, {
          flexShrink: 0,
          content: this.toolRowContent(op),
        });
        this.toolRows.set(op.id, row);
        this.progressTree.add(row);
      } else {
        row.content = this.toolRowContent(op);
      }
    } else {
      this.activeTools.delete(op.id);
      const row = this.toolRows.get(op.id);
      // An end for an id we never saw start (out-of-order delivery) still shows its result row, never
      // dropped — a finished tool the learner should see.
      if (row) {
        row.content = this.toolRowContent(op);
      } else {
        const fresh = new TextRenderable(this.renderer, {
          flexShrink: 0,
          content: this.toolRowContent(op),
        });
        this.toolRows.set(op.id, fresh);
        this.progressTree.add(fresh);
      }
    }
    this.renderer.requestRender();
  }

  // The dim `⏺ name(summary)  <glyph>` line for one tool op. Active rows show the spinner (cycled by the
  // ticker); ended rows show ✔ {ms}s or ✖. Names the tool/phase + a one-line gloss, never raw args.
  private toolRowContent(op: {
    phase: "start" | "end";
    id: string;
    name: string;
    summary?: string;
    ok?: boolean;
    ms?: number;
  }): StyledText {
    const label = op.summary ? `${op.name}(${op.summary})` : op.name;
    if (op.phase === "start") {
      return {
        chunks: [fg(theme.muted)(`⏺ ${label}  ${SPINNER_FRAMES[this.spinnerFrame]}`)],
      } as StyledText;
    }
    const result =
      op.ok === false
        ? fg(theme.wrong)("✖")
        : fg(theme.correct)(`✔${op.ms !== undefined ? ` ${(op.ms / 1000).toFixed(1)}s` : ""}`);
    return { chunks: [fg(theme.muted)(`⏺ ${label}  `), result] } as StyledText;
  }

  // THINKING-TRACES: render the model's live reasoning inside the tree, DIM (theme.muted) and BOUNDED (the
  // last few lines, never the whole reasoning dump) — tier two of the contrast ladder. The daemon pushed the
  // throttled, accumulated thinking text straight to the live sink (a transient `trace` CanvasOp — never
  // Canvas state, never journaled); the livedriver routes it here. Shown only while the tree is up; cleared
  // when the tree is destroyed (the next mount), so it never outlives the wait. A trace arriving with no
  // tree (the wait already ended) is dropped, never a leaked orphan line. Local chrome only: never stored,
  // never journaled, never egressed (local-first).
  showThinkingTrace(text: string): void {
    if (!this.progressTree) return;
    const content = { chunks: [fg(theme.muted)(boundTrace(text))] } as StyledText;
    if (this.thinkingTrace) {
      this.thinkingTrace.content = content;
    } else {
      this.thinkingTrace = new TextRenderable(this.renderer, {
        wrapMode: "word",
        width: "100%",
        flexShrink: 0,
        content,
      });
      this.progressTree.add(this.thinkingTrace);
    }
    this.renderer.requestRender();
  }

  // The streaming prose tail (progress-UX design §3): the tutor's final answer streams token-by-token as
  // the ONE full-contrast (theme.text) region with a ▌ caret — tier three, the only bright thing in the
  // tree, so the eye lands on the answer. Accumulated + throttled upstream; this just restamps the tail.
  // Lives inside the tree, so it is destroyed with it on the turn's mount and replaced by the journaled
  // markdown card — the two never coexist. Dropped if the tree is not up. Local chrome only.
  streamProse(text: string): void {
    if (!this.progressTree) return;
    const content = { chunks: [fg(theme.text)(`${text}▌`)] } as StyledText;
    if (this.proseTail) {
      this.proseTail.content = content;
    } else {
      this.proseTail = new TextRenderable(this.renderer, {
        wrapMode: "word",
        width: "100%",
        flexShrink: 0,
        content,
      });
      this.progressTree.add(this.proseTail);
    }
    this.renderer.requestRender();
  }

  // Restamp the header's live usage cell (progress-UX design §3): a compact right-aligned `↑ Nk tok · $X`,
  // cost shown only when the adapter priced the turn (honest, matching the status bar). A transient MIRROR
  // of the in-flight usage — the durable cumulative number stays in the footer status bar. Dropped if the
  // tree is not up. Restamped per usage op, never a per-token counter (that would bust scrollback).
  setLiveUsage(totalTokens: number, costUsd?: number): void {
    if (!this.progressTree || !this.headerUsage) return;
    this.liveUsage = { totalTokens, costUsd };
    this.headerUsage.content = this.headerUsageContent();
    this.renderer.requestRender();
  }

  // The "⋯ tutor is thinking… (Ns)" header content at the current elapsed second, with the spinner. Floor
  // of the wall-clock delta since setThinking(true), so the count is the legible "how long have I waited".
  private headerClockContent(): StyledText {
    const seconds = Math.max(0, Math.floor((this.clock() - this.thinkingSince) / 1000));
    const spin = this.activeTools.size > 0 ? SPINNER_FRAMES[this.spinnerFrame] : "⋯";
    return { chunks: [fg(theme.muted)(`${spin} tutor is thinking… (${seconds}s)`)] } as StyledText;
  }

  // The header's right-aligned usage cell content: `↑ Nk tok · $X` (cost only when priced), or empty until
  // the first usage op. Tokens are shown compactly so the volatile number stays a glance, not a read.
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

  // The ~1s ticker body (and the test's manual re-read after advancing the clock): advance the spinner one
  // frame, re-stamp the header clock + usage from the current elapsed count, advance every active tool
  // row's spinner, and ask for a repaint. A no-op if the tree is already gone (no leaked tick).
  private refreshThinking(): void {
    if (!this.progressTree) return;
    this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
    if (this.headerClock) this.headerClock.content = this.headerClockContent();
    if (this.headerUsage) this.headerUsage.content = this.headerUsageContent();
    // Active rows animate; finished rows stay put. Re-stamp only the active ones (from their stored start
    // op, so the name/summary stay faithful) so a ✔/✖ never re-spins.
    for (const start of this.activeTools.values()) {
      const row = this.toolRows.get(start.id);
      if (row) row.content = this.toolRowContent({ phase: "start", ...start });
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
    const line = new TextRenderable(this.renderer, {
      wrapMode: "word",
      width: "100%",
      flexShrink: 0,
      content: { chunks: [fg(color)(text)] } as StyledText,
    });
    this.transcript.add(line);
  }

  // A PERSISTENT notice (dogfood Finding 2; ADR-0027): pin a one-row badge at the top of the chrome that
  // STAYS visible — and, critically, survives a focus-placement takeover (which hides the transcript). The
  // RESTRICTED indicator uses this so a learner in a full-screen lesson still sees that custom widgets are
  // paused. Built once and re-stamped on a repeat notice (idempotent — the daemon re-emits it on late
  // attach). Lives at the TOP of the shell column normally; mountFocus/restoreFromFocus reparent it so it
  // shows in the focus layer too. The thinking line is untouched (this is standing chrome, not a wait).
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
    // Pin it above the transcript in the shell column; mountFocus reparents it into the focus layer when a
    // full-screen lesson takes over (and restoreFromFocus brings it back), so it shows in both modes.
    if (this.focusTakeover)
      this.focusTakeover.layer.insertBefore(this.restrictedBanner, this.focusTakeover.renderable);
    else this.root.insertBefore(this.restrictedBanner, this.transcript);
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

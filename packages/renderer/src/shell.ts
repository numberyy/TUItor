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
import { type Confirm, PasteGuard } from "./pasteTaint";
import {
  type ComponentCrash,
  type ComponentEvent,
  type GeneratedComponentModule,
  PluginHost,
} from "./plugin-host";
import type { PrefabDef } from "./prefab";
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
  // The transient "tutor is thinking…" line, while it is shown (setThinking).
  private thinkingLine?: TextRenderable;
  // THINKING-TRACES: the dim, bounded reasoning trace rendered UNDER the thinking line, while it is
  // shown. Shares the thinking line's lifecycle — cleared by setThinking(false) (and so by the agent's
  // next mount, which calls it) — so the live reasoning never outlives the wait it narrates. Transient
  // renderer chrome only: never stored, never journaled, never egressed (local-first).
  private thinkingTrace?: TextRenderable;
  // PART A — the wall-clock reading when setThinking(true) was called, so the line can show elapsed
  // seconds, and the ~1s ticker that refreshes it. Both cleared by setThinking(false) AND destroy()
  // so the interval never leaks past the line it updates.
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
  ): { id: string; renderable: Renderable } {
    Placement.parse(placement);
    const renderable = def.mount({ ctx: this.renderer, props, client: this.client });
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
    layer.add(renderable);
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

  // A transient "tutor is thinking…" line so the learner isn't staring at a blank screen during the
  // agent's slow turn (the model can take a while before its first mount — the first teaching turn is
  // ~120-150s, so a static line reads as a hang). PART A: the line counts elapsed seconds up from when
  // setThinking(true) was called, so the wait is LEGIBLE; a ~1s ticker refreshes it (requestRender so a
  // passive frame repaints). Shown when a message is sent (the seed / the footer submit) and cleared by
  // the live driver the instant the agent's next mount lands. Idempotent: setThinking(true) twice keeps
  // the one line and its running clock; (false) with none is a no-op and clears the ticker (no leak).
  // Local chrome, never a daemon mount.
  setThinking(on: boolean): void {
    if (on) {
      if (this.thinkingLine) return;
      this.thinkingSince = this.clock();
      const line = new TextRenderable(this.renderer, {
        flexShrink: 0,
        content: this.thinkingContent(),
      });
      this.thinkingLine = line;
      this.transcript.add(line);
      // Refresh the elapsed count ~once a second. requestRender so a frame with no other change still
      // repaints the growing count. Cleared on setThinking(false) and destroy() — never leaked.
      this.thinkingTimer = this.ticker.start(() => this.refreshThinking(), 1000);
    } else {
      if (this.thinkingTimer !== undefined) {
        this.ticker.stop(this.thinkingTimer);
        this.thinkingTimer = undefined;
      }
      if (this.thinkingLine) {
        this.transcript.remove(this.thinkingLine.id);
        this.thinkingLine.destroyRecursively();
        this.thinkingLine = undefined;
      }
      // THINKING-TRACES share the thinking line's lifecycle: when the wait ends (the next mount lands,
      // or the line is cleared), the reasoning trace under it goes too — never a leaked dim block.
      this.clearThinkingTrace();
    }
  }

  // THINKING-TRACES: render the model's live reasoning UNDER the "⋯ thinking… (Ns)" line, as a dim,
  // BOUNDED block (the last few lines, never the whole reasoning dump). The daemon pushed the throttled,
  // accumulated thinking text straight to the live sink (a transient `trace` CanvasOp — never Canvas
  // state, never journaled); the livedriver routes it here. Shown only while the thinking line is up:
  // before the first mount, the wait is now legible AND the model's reasoning scrolls dim beneath it.
  // Cleared by setThinking(false) — and so by the agent's next mount, which calls it — so it never
  // outlives the wait. A trace arriving with no thinking line (the wait already ended) is dropped, never
  // a leaked orphan line. Local chrome only: never stored, never journaled, never egressed (local-first).
  showThinkingTrace(text: string): void {
    if (!this.thinkingLine) return;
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
      this.transcript.add(this.thinkingTrace);
    }
    this.renderer.requestRender();
  }

  // Tear down the reasoning-trace block if one is shown. Shared by setThinking(false); a no-op when no
  // trace is up. Mirrors the thinking-line teardown so the dim block never leaks past the wait.
  private clearThinkingTrace(): void {
    if (!this.thinkingTrace) return;
    this.transcript.remove(this.thinkingTrace.id);
    this.thinkingTrace.destroyRecursively();
    this.thinkingTrace = undefined;
  }

  // The "⋯ tutor is thinking… (Ns)" content at the current elapsed second. Floor of the wall-clock
  // delta since setThinking(true), so the count is the legible "how long have I waited" the learner sees.
  private thinkingContent(): StyledText {
    const seconds = Math.max(0, Math.floor((this.clock() - this.thinkingSince) / 1000));
    return { chunks: [fg(theme.muted)(`⋯ tutor is thinking… (${seconds}s)`)] } as StyledText;
  }

  // The ~1s ticker body (and the test's manual re-read after advancing the clock): re-stamp the line
  // with the current elapsed count and ask for a repaint. A no-op if the line is already gone.
  private refreshThinking(): void {
    if (!this.thinkingLine) return;
    this.thinkingLine.content = this.thinkingContent();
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

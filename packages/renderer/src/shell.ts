import {
  BoxRenderable,
  bold,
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
import type { Manifest, SyllabusStateEntry } from "@tuitor/schemas";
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
// Inside either mode the layout is the "bounded stage + plan spine" column (the owner's locked
// lesson layout): a pinned `you-are-here` plan SPINE on TOP (the overview-map of the Syllabus,
// driven by setSpine), then a BOTTOM-ANCHORED ScrollBox TRANSCRIPT (where `flow` Artifacts land
// as blocks and finished activities collapse to one-line summaries), then a bounded STAGE that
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
// ONE place — under the plan rail — where it fills naturally as the lesson grows. The old posture
// (top-aligned transcript + a stage that always reserved its full clamp) stranded a small card
// between two ~10-row voids on a 40-row terminal — "a small box lost in emptiness" (owner, live).

export type ShellMode = "split-footer" | "alternate-screen";

// The fraction of the viewport the bounded stage may occupy (Phase 3b — "bound active-activity
// height"). A focus/stage activity is clamped to this many rows (with a small floor for tiny
// terminals) and scrolls WITHIN the stage if its content is taller — so a tall editor or simulation
// never eats the whole screen, and the transcript + spine + input stay on screen above/below it.
const STAGE_VIEWPORT_FRACTION = 0.55;
const MIN_STAGE_ROWS = 6;

// The pinned plan SPINE is a compact RAIL on top (Phase 3c — the owner's "you-are-here plan rail"), so
// it is bounded too: it may take at most this fraction of the viewport (floored for tiny terminals) and
// scrolls within if the reused overview-map (node-link + checklist) is taller, so a long plan never
// pushes the transcript/conversation off the screen.
const SPINE_VIEWPORT_FRACTION = 0.34;
const MIN_SPINE_ROWS = 5;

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

// The cold-start placeholder row (progress-UX design §2a): a dim learner-facing line under the header,
// shown the instant setThinking(true) fires (before the first real tool ping) so the opening ~16s of
// authoring isn't a blank screen. Removed once the first real phase row appears (the wire is honest:
// the moment the agent reports a real tool, this stand-in yields to the mapped phase narration).
const SKELETON_LABEL = "Getting your lesson ready…";

// The no-progress watchdog (closes the HANG case the error card misses): the error card surfaces a model
// call that ends in stopReason:"error", but a credential that is dead/empty, a network stall, or a silently
// wedged agent produces NO reply at all — no error, just an ever-counting "thinking…". If NO progress signal
// (a tool ping, streamed tokens, a reasoning trace, or a mount) has arrived after this many seconds, the
// tutor is almost certainly not responding, not merely slow, so we surface an actionable line in-frame.
// Generous — well past a reasoning model's normal time-to-first-token, where tokens DO stream within the
// first ~30s — so a slow-but-working turn never trips it. Env-overridable for slow links.
const NO_PROGRESS_SECONDS =
  Number.parseInt(process.env.TUITOR_NO_PROGRESS_SECONDS ?? "60", 10) || 60;
const NO_PROGRESS_MESSAGE =
  "⚠ No response from the tutor yet — usually a connection or sign-in problem. Press Ctrl-C, then run `tuitor doctor`.";

// The learner-facing PHASE narration (progress-UX design §2b). The daemon emits RAW Dispatch method names
// on the wire (placeTrack, upsertConcept, proposeSyllabus, …) — honest, but dev-flavored. The renderer maps
// each method to ONE of a handful of learner phases and collapses consecutive same-phase calls into ONE row,
// so the learner reads "Planning your lesson" / "Building the activity" instead of a wall of internal verbs.
// The wire stays unchanged; only the display maps. A `key` groups same-phase calls (one row per key); the
// `label` is the row's learner-facing text. An unmapped method falls to the generic "Working" phase.
type Phase = { key: string; label: string };
const PHASE_WORKING: Phase = { key: "working", label: "Working" };
const PHASE_BY_METHOD: Record<string, Phase> = (() => {
  const planning: Phase = { key: "planning", label: "Planning your lesson" };
  const building: Phase = { key: "building", label: "Building the activity" };
  const drawing: Phase = { key: "drawing", label: "Drawing it on the canvas" };
  const lookup: Phase = { key: "lookup", label: "Looking something up" };
  const widget: Phase = { key: "widget", label: "Building a custom widget" };
  const map: Record<string, Phase> = {};
  const put = (methods: string[], phase: Phase) => {
    for (const m of methods) map[m] = phase;
  };
  put(
    [
      "placeTrack",
      "upsertConcept",
      "upsertConceptEdge",
      "mintMisconception",
      "proposeSyllabus",
      "ratifySyllabus",
      "progressSyllabus",
      "scaffold",
    ],
    planning,
  );
  put(["openActivity", "propose", "ratify", "schedule", "closeActivity"], building);
  put(["mount", "patch", "advanceStep"], drawing);
  put(["webSearch"], lookup);
  put(["searchComponents", "generateComponent"], widget);
  return map;
})();

// Map a raw Dispatch method name to its learner-facing phase (progress-UX design §2b). An unmapped method
// (a read like syllabusState, or a new tool) lands in the generic "Working" phase rather than leaking the
// raw verb — the narration stays learner-legible no matter what the agent calls.
function phaseFor(method: string): Phase {
  return PHASE_BY_METHOD[method] ?? PHASE_WORKING;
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
  // unmount / stage-clear the Shell must release THAT callback (host.destroy) or it ticks forever
  // against a destroyed pane — an orphaned frame callback. Tracked here so unmount finds and tears down
  // the host, not just the renderable.
  private readonly componentHosts = new Map<string, PluginHost>();
  private readonly pasteGuard?: PasteGuard;
  // The root column the shell builds (spine + transcript + stage + input + footer). Held so the
  // pinned plan spine and the bounded stage can be inserted in the right place and the persistent
  // restricted badge can be pinned at the column top.
  private readonly root: BoxRenderable;
  // The pinned `you-are-here` plan SPINE region at the TOP of the column (Phase 3c). A bounded ScrollBox
  // RAIL: empty (zero-height) until setSpine populates it with a COMPACT plan-rail box (one row per
  // ratified step), held to a FIXED height clamped to a small fraction of the viewport (scrolling within
  // if a long plan is taller) so it never pushes the transcript off the screen — and a fixed height (not
  // height:"auto") never lets the transcript below bleed up into the rail. Re-stamped in place on each
  // setSpine so the marker moves without disturbing the transcript/stage below. This is the shell's OWN
  // spine, distinct from an agent-authored `pinned`/`flow` overview-map (which still routes normally).
  private readonly spine: ScrollBoxRenderable;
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
  // persistent notice and pinned above the spine.
  private restrictedBanner?: TextRenderable;
  // The "[n] next part →" hint beside the learner-message input (felt-stuck forward affordance), shown
  // ONLY when the active interactive activity is complete (the live driver fires the prefab's onComplete
  // edge). Lazily built + destroyed so a session with no complete activity is byte-identical to the
  // pre-hint layout — an always-present even-empty width:100% row shifts the column, exactly like the
  // restricted badge and the progress tree. Cleared on the next mount / a learner message / session move.
  private nextPartHint?: TextRenderable;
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
  // One row per learner-facing PHASE (progress-UX design §2b), keyed by the phase KEY (not the tool-call
  // id): consecutive same-phase calls collapse into ONE row that spins while any of that phase's calls are
  // in flight and check-marks when they all finish. A finished phase row stays visible (a small completed
  // checklist of the lesson's build). The raw per-tool method name never reaches the learner — it is mapped
  // to a phase here. Insertion order is the on-screen order (the order phases first started).
  private readonly phaseRows = new Map<string, TextRenderable>();
  // The set of in-flight tool-call ids per phase key — the phase's "call depth". A phase row spins while
  // its set is non-empty and check-marks when it empties; an `end` removes the id from its phase's set.
  private readonly phaseDepth = new Map<string, Set<string>>();
  // The phase each in-flight tool-call id belongs to, so an `end` (which carries the id, not the phase) can
  // find and decrement the right phase's depth. Cleared as each call ends.
  private readonly toolPhase = new Map<string, Phase>();
  // Phase keys that had at least one FAILED call, so the row settles to ✖ instead of ✔ when it finishes — a
  // failure in the lesson's build stays visible to the learner (and the agent's Digest carries the real error).
  private readonly phaseFailed = new Set<string>();
  // The phase key currently being narrated as ACTIVE — the last phase a call started under. When a call for
  // a DIFFERENT phase starts, this prior phase is check-marked (the narration reads as a clean linear
  // sequence even when the agent's calls overlap). Undefined until the first real tool ping.
  private activePhaseKey?: string;
  // The dim cold-start placeholder row under the header (progress-UX design §2a), shown until the first real
  // phase row appears. Held so the first phase ping can remove it; shares the tree's lifecycle otherwise.
  private skeletonRow?: TextRenderable;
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
  // No-progress watchdog state: `sawProgress` flips true on the first real progress signal of a thinking
  // cycle (a tool ping / streamed tokens / a trace / a mount); `noProgressWarned` adds the warning row at
  // most once. Both reset by setThinking(true), so each wake gets a fresh window.
  private sawProgress = false;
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
    // The pinned plan SPINE at the very top (Phase 3c): a bounded ScrollBox rail that holds the
    // overview-map of the Syllabus once setSpine populates it. Starts COLLAPSED (height 0) so a session
    // with no ratified plan looks exactly as before; setSpine expands it to height:auto under a clamped
    // maxHeight so a long plan scrolls within the rail instead of dominating the column.
    this.spine = new ScrollBoxRenderable(renderer, {
      id: "plan-spine",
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
    root.add(this.spine);
    root.add(this.transcript);
    root.add(this.stage);
    // The learner-message input sits between the bounded stage and the pinned footer (the status
    // bar): the learner types here, the status bar stays put below, and the input is ALWAYS visible
    // (even with a focus activity on the stage above it). Wired only when a clock was injected (the
    // live Shell) so the playback/test Shell layout is unchanged. On Enter it emits a learner_message
    // — the only event that wakes the agent immediately — then clears.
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
  // the spine, transcript, footer) stay visible — the activity lands in a clamped region above the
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
  // stage (which collapses back to zero height), leaving the transcript/spine/input/footer untouched —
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
    // The learner chose the conversational path — a new turn is coming, so drop the [n] next-part hint
    // (it belonged to the just-completed activity). The next mount re-decides whether to show it.
    this.setNextPartHint(false);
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

  // Drive the pinned plan SPINE (Phase 3c — "pinned you-are-here plan rail on TOP"). Re-stamps the
  // top-of-column spine region with the overview-map of the ratified Syllabus: each entry becomes a plan
  // row (its SyllabusStatus the checklist glyph) AND a map node, with `current` the moving `you-are-here`
  // marker. The host feeds the syllabusState entries + cursor (the same read the agent's overview-map
  // wants); the shell HOSTS the spine, the agent never authors it (so the plan is always visible even
  // before the agent draws its own map). Empty entries clear the spine back to zero height. Re-mounting
  // in place keeps the transcript + stage below it undisturbed. The spine is DISPLAY-ONLY (no revisit
  // wake here — that stays on the agent-authored `pinned` map, back-nav.test) so a refresh never steals
  // the Tab target. Degrades like any prefab: an unrenderable map floors to a markdown outline, never a
  // crash.
  setSpine(entries: SyllabusStateEntry[], current: string | null): void {
    for (const child of this.spine.getChildren()) this.spine.remove(child.id);
    const ratified = entries.filter((e) => e.ratified);
    if (ratified.length === 0) {
      // No committed plan — collapse the rail back to zero height (the flow-only layout returns exactly).
      this.spine.height = 0;
      this.spine.maxHeight = undefined;
      this.renderer.requestRender();
      return;
    }
    // The rail is a COMPACT bordered box (Phase 3c — the owner's thin "you-are-here plan rail" on top),
    // ONE row per ratified step: a status glyph + the label, the `current` step marked ◉ and bold. A
    // fixed reserved height (the row count + the box's 2 border rows, CLAMPED to a small fraction of the
    // viewport) keeps it a thin pinned strip that never pushes the transcript off the screen and — being
    // a FIXED height, not height:"auto" — never lets the transcript below bleed up into the rail (the
    // bulky node-link overview-map's auto height did, dogfood). A plan taller than the clamp scrolls
    // within the rail's ScrollBox. This is the shell's OWN spine; an agent-authored overview-map still
    // routes normally through the registry.
    const rows = ratified.length + 2;
    this.spine.height = Math.min(
      rows,
      Math.max(MIN_SPINE_ROWS, Math.floor(this.renderer.height * SPINE_VIEWPORT_FRACTION)),
    );
    this.spine.maxHeight = undefined;
    this.spine.add(this.planRail(ratified, current));
    this.renderer.requestRender();
  }

  // The compact plan-rail box for the spine (Phase 3c): a bordered "plan" panel with one styled row per
  // ratified step — the status glyph (done ▣ / in-progress ▶ / untouched ☐), the label, and a leading ◉
  // + bold on the `current` you-are-here step. Display-only chrome (no key handling, no revisit wake), so
  // a refresh never steals the Tab target. Built fresh each setSpine and re-added in place.
  private planRail(ratified: SyllabusStateEntry[], current: string | null): BoxRenderable {
    const box = new BoxRenderable(this.renderer, {
      id: "plan-rail",
      border: true,
      borderColor: theme.border,
      title: "plan",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
    });
    for (const e of ratified) {
      const here = e.concept === current;
      const glyph = e.status === "done" ? "▣" : e.status === "in_progress" ? "▶" : "☐";
      const color =
        e.status === "done"
          ? theme.correct
          : e.status === "in_progress"
            ? theme.accent
            : theme.muted;
      const marker = here ? bold(fg(theme.accent)("◉ ")) : fg(theme.text)("  ");
      const label =
        here || e.status === "in_progress"
          ? bold(fg(theme.text)(e.label))
          : fg(theme.text)(e.label);
      box.add(
        new TextRenderable(this.renderer, {
          wrapMode: "none",
          flexShrink: 0,
          content: { chunks: [marker, fg(color)(`${glyph} `), label] } as StyledText,
        }),
      );
    }
    return box;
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
      this.sawProgress = false;
      this.noProgressWarned = false;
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
      // The cold-start placeholder (progress-UX design §2a): a dim learner-facing line right under the
      // header, shown INSTANTLY so the opening ~16s of authoring isn't a blank screen. Removed the moment
      // the first real phase row appears (showToolActivity drops it), so it never coexists with the real
      // narration — a stand-in, not a permanent row.
      this.skeletonRow = new TextRenderable(this.renderer, {
        flexShrink: 0,
        content: { chunks: [fg(theme.muted)(SKELETON_LABEL)] } as StyledText,
      });
      tree.add(this.skeletonRow);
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
      this.skeletonRow = undefined;
      this.phaseRows.clear();
      this.phaseDepth.clear();
      this.toolPhase.clear();
      this.phaseFailed.clear();
      this.activePhaseKey = undefined;
      this.liveUsage = undefined;
    }
  }

  // One learner-facing PHASE row inside the tree (progress-UX design §2b): the raw Dispatch method name is
  // mapped to a phase ("Planning your lesson" / "Building the activity" / …) and consecutive same-phase calls
  // COLLAPSE into ONE row. A `start` removes the cold-start skeleton, check-marks the prior phase when this is
  // a NEW phase, locates-or-adds this phase's row, and records the call as in-flight (the phase spins while any
  // of its calls run). An `end` clears the call from its phase's depth; when that depth empties the row
  // check-marks (✔), or ✖ if any of the phase's calls failed. A finished phase row stays visible. Dropped if
  // the tree is not up (the wait already ended): a tool ping never resurrects a torn-down tree.
  showToolActivity(op: {
    phase: "start" | "end";
    id: string;
    name: string;
    summary?: string;
    ok?: boolean;
    ms?: number;
  }): void {
    if (!this.progressTree) return;
    this.sawProgress = true;
    if (op.phase === "start") {
      // The first real phase ping retires the cold-start placeholder — the real narration takes over.
      if (this.skeletonRow) {
        this.progressTree.remove(this.skeletonRow.id);
        this.skeletonRow.destroyRecursively();
        this.skeletonRow = undefined;
      }
      const phase = phaseFor(op.name);
      // A NEW phase starting check-marks whatever phase was narrated as active, so the narration reads as a
      // clean linear sequence even when the agent's underlying calls overlap (design §2b: "check-mark the
      // prior phase when a new phase starts").
      if (this.activePhaseKey !== undefined && this.activePhaseKey !== phase.key) {
        this.finalizePhase(this.activePhaseKey);
      }
      this.activePhaseKey = phase.key;
      this.toolPhase.set(op.id, phase);
      let depth = this.phaseDepth.get(phase.key);
      if (!depth) {
        depth = new Set<string>();
        this.phaseDepth.set(phase.key, depth);
      }
      depth.add(op.id);
      let row = this.phaseRows.get(phase.key);
      if (!row) {
        row = new TextRenderable(this.renderer, {
          flexShrink: 0,
          content: this.phaseRowContent(phase, "active"),
        });
        this.phaseRows.set(phase.key, row);
        this.progressTree.add(row);
      } else {
        // A same-phase call re-arriving (or returning from done back to active) re-spins the existing row.
        row.content = this.phaseRowContent(phase, "active");
      }
    } else {
      // An end carries the call id, not the phase — recover the phase from the start (or remap by name for an
      // end we never saw start under, out-of-order delivery). Decrement the phase's depth; a failed call marks
      // the phase failed.
      const phase = this.toolPhase.get(op.id) ?? phaseFor(op.name);
      this.toolPhase.delete(op.id);
      const depth = this.phaseDepth.get(phase.key);
      if (depth) depth.delete(op.id);
      if (op.ok === false) this.phaseFailed.add(phase.key);
      // Ensure the row exists even for an unseen-start end, then settle it if no calls remain in flight.
      if (!this.phaseRows.get(phase.key)) {
        const fresh = new TextRenderable(this.renderer, {
          flexShrink: 0,
          content: this.phaseRowContent(phase, "active"),
        });
        this.phaseRows.set(phase.key, fresh);
        this.progressTree.add(fresh);
      }
      if (!depth || depth.size === 0) this.finalizePhase(phase.key);
    }
    this.renderer.requestRender();
  }

  // Settle a phase row to its finished glyph (progress-UX design §2b): ✔ when all its calls succeeded, ✖ if
  // any failed. Leaves the row in place (a small completed checklist of the lesson's build). If this was the
  // active phase, clears the active marker so a later tick stops re-spinning it.
  private finalizePhase(key: string): void {
    const row = this.phaseRows.get(key);
    if (row) {
      const phase = this.phaseByKey(key);
      row.content = this.phaseRowContent(phase, this.phaseFailed.has(key) ? "failed" : "done");
    }
    if (this.activePhaseKey === key) this.activePhaseKey = undefined;
  }

  // Resolve a phase by its key back to the {key,label} record (for a re-stamp after only the key was kept).
  // Falls back to the generic Working phase if some future caller passes an unknown key.
  private phaseByKey(key: string): Phase {
    if (key === PHASE_WORKING.key) return PHASE_WORKING;
    for (const p of Object.values(PHASE_BY_METHOD)) if (p.key === key) return p;
    return PHASE_WORKING;
  }

  // The dim `⏺ <phase label>  <glyph>` line for one phase row (progress-UX design §2b). An active phase shows
  // the braille spinner (cycled by the ticker); a finished one shows ✔ (theme.correct) or ✖ (theme.wrong). No
  // raw method name, no per-tool ms/args — just the learner-facing phase + its state.
  private phaseRowContent(phase: Phase, state: "active" | "done" | "failed"): StyledText {
    if (state === "active") {
      return {
        chunks: [fg(theme.muted)(`⏺ ${phase.label}  ${SPINNER_FRAMES[this.spinnerFrame]}`)],
      } as StyledText;
    }
    const result = state === "failed" ? fg(theme.wrong)("✖") : fg(theme.correct)("✔");
    return { chunks: [fg(theme.muted)(`⏺ ${phase.label}  `), result] } as StyledText;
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
    this.sawProgress = true;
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
    this.sawProgress = true;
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
    if (totalTokens > 0) this.sawProgress = true;
    this.liveUsage = { totalTokens, costUsd };
    this.headerUsage.content = this.headerUsageContent();
    this.renderer.requestRender();
  }

  // The "⋯ tutor is thinking… (Ns)" header content at the current elapsed second, with the spinner. Floor
  // of the wall-clock delta since setThinking(true), so the count is the legible "how long have I waited".
  private headerClockContent(): StyledText {
    const seconds = Math.max(0, Math.floor((this.clock() - this.thinkingSince) / 1000));
    const spin = this.activePhaseKey !== undefined ? SPINNER_FRAMES[this.spinnerFrame] : "⋯";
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
  // frame, re-stamp the header clock + usage from the current elapsed count, advance the ACTIVE phase row's
  // spinner, and ask for a repaint. A no-op if the tree is already gone (no leaked tick).
  private refreshThinking(): void {
    if (!this.progressTree) return;
    this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
    if (this.headerClock) this.headerClock.content = this.headerClockContent();
    if (this.headerUsage) this.headerUsage.content = this.headerUsageContent();
    // The active phase row animates; finished rows stay put (a ✔/✖ never re-spins). Only the currently
    // narrated phase is active, so only its row needs the new spinner frame.
    if (this.activePhaseKey !== undefined) {
      const row = this.phaseRows.get(this.activePhaseKey);
      if (row) row.content = this.phaseRowContent(this.phaseByKey(this.activePhaseKey), "active");
    }
    // No-progress watchdog: nothing has come back from the tutor (no tool ping, tokens, trace, or mount)
    // after NO_PROGRESS_SECONDS — surface the actionable line ONCE so the learner isn't left watching the
    // spinner count up over a dead credential / stalled connection. Added to the tree, so it clears with it.
    if (
      !this.sawProgress &&
      !this.noProgressWarned &&
      this.clock() - this.thinkingSince >= NO_PROGRESS_SECONDS * 1000
    ) {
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
    const line = new TextRenderable(this.renderer, {
      wrapMode: "word",
      width: "100%",
      flexShrink: 0,
      content: { chunks: [fg(color)(text)] } as StyledText,
    });
    this.transcript.add(line);
  }

  // A PERSISTENT notice (dogfood Finding 2; ADR-0027): pin a one-row badge at the very top of the
  // column that STAYS visible. The RESTRICTED indicator uses this so the learner always sees that custom
  // widgets are paused. With the bounded-stage layout the column is never hidden (a focus activity
  // mounts into the stage, not a full-terminal layer), so the badge simply lives above the spine and is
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
    // Pin it above the spine (the topmost column child), so it sits at the very top in every state.
    this.root.insertBefore(this.restrictedBanner, this.spine);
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

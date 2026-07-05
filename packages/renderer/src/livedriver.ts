import type { Renderable } from "@opentui/core";
import {
  type CanvasOp,
  type Item,
  JudgeDeferred,
  type Manifest,
  SessionUsage,
  SyllabusState,
} from "@tuitor/schemas";
import { admitComponent } from "./admission";
import type { DispatchClient } from "./client";
import type { ComponentCrash, GeneratedComponentModule } from "./plugin-host";
import { componentReviewPrefab } from "./prefabs/component-review";
import { explainBackPrefab } from "./prefabs/explainback";
import { markdownPrefab } from "./prefabs/markdown";
import { statusBarPrefab } from "./prefabs/statusbar";
import { resolveArtifact } from "./registry";
import { SceneRenderable } from "./scene";
import type { Shell } from "./shell";

// The identity + source of a quarantined Generated Component the human reviews before it may mount in a
// Restricted session (P1-6; ADR-0019/0020/0027). The `source` is what the trust-check Refusal carried —
// the exact text the human reads and `approveComponent` records against the id (C2). `trustPath` is the
// outside-source path that Restricted the session, when an ingest set one (ADR-0027 slice 4): present →
// the pane offers "approve & always trust this source", which persists that path so the next session
// ingesting it opens Trusted. Absent (a paste/memory_out restriction) → the pane offers only the
// session-scoped approve.
export type ReviewableComponent = {
  name: string;
  version: string;
  source: string;
  trustPath?: string;
};

// How the live driver loads, supervises, and admits a Generated Component (M2/M5). Injected so a test
// stands a fixture module + a recording report in for the real `import()` + emitEvent. `load` is the
// PluginHost dynamic-import seam; `admit` defaults on (the renderer runs the bless gates and the driver
// submits the verdict via recordAdmission) but a test can turn it off to isolate the mount/crash path.
//
// `review` is the renderer-side review-to-unlock seam (P1-6; ADR-0019). In a RESTRICTED session a fresh
// quarantined T3 is Refused at mount with `approveComponent` as the alternative — but the agent has no
// approveComponent tool (C1), so the LEARNER must act. The daemon pushes a transient `review_component` op
// to the live sink on that Refusal (dispatch.ts), which apply() turns into LiveDriver.reviewComponent: it
// mounts the component-review pane (the human reads the source and presses y/N, which calls approveComponent),
// so T3 is no longer dead in exactly the sessions where the trust ladder matters. Absent → reviewComponent is
// a no-op (a clean-session driver, or a test isolating the mount path): nothing can be reviewed-to-unlock.
export type ComponentDeps = {
  load: (source: string) => Promise<GeneratedComponentModule>;
  admit?: boolean;
  // Whether the driver may mount the review pane on a review request. Defaults on when componentDeps is
  // present (the live CLI driver); a test turns it off to isolate the mount/crash path from the review UI.
  review?: boolean;
};

// The live Canvas driver (live-session loop design §3) — the socket-fed sibling of playback.ts.
// Where the playback driver walks a recorded Journal on a timer, this driver applies a stream of
// CanvasOps (the daemon's DELIVERY of already-journaled mount/patch/unmount/advanceStep results, the
// daemon stays authoritative) to a live Shell as they arrive. It owns NO protocol state: a gate
// advance the learner makes still round-trips through `advanceStep` (the SceneGate wired below), and
// a delivered `step` op is just a fold to keep a passive renderer in sync with the authoritative
// position — never a state move. It reuses Shell.mount/mountScene, the prefab registry, and the
// SceneRenderable patch/fold methods; it adds only the handle bookkeeping the wire needs.
//
// CanvasOps are keyed by `handle` (the daemon's mount handle), but the Shell tracks renderables by
// their own renderable id. The driver keeps the one map between them (handle → mounted), so a
// later patch/unmount/step op finds the live renderable the mount op produced.

// The op feed the driver consumes. The CLI implements it over the socket (`next` resolves the next
// pushed CanvasUpdate's op, exactly like the agent client's `nextDigest`); a test feeds an in-memory
// queue. `next` resolves to undefined when the stream ends (the session closed), which stops the run
// loop cleanly. Mirrors the playback driver's "one source, walked to completion" shape.
export interface CanvasSource {
  next(): Promise<CanvasOp | undefined>;
}

// The open Activity an attempt behind a gate is logged under. The host (CLI) owns session lifecycle,
// so it supplies the current activity; the driver threads it into every SceneGate it wires. A static
// string is the common case; a getter lets the host track the activity as it opens new ones.
export type ActivitySource = string | (() => string);

function activityOf(a: ActivitySource): string {
  return typeof a === "function" ? a() : a;
}

// The prefab names that are TEACHING ACTIVITIES (Phase 3d — "completed steps collapse to one-line
// summaries", the owner's linked-not-endless-scroll layout). A teaching activity is a quiz/editor/
// recall/worked-example/exit-ticket/explain-back or one of the R3 interactive visuals — the widgets a
// lesson STEP is built from. Chrome is everything else: markdown PROSE, hint lines, the status bar, the
// pinned overview-map, a run-output card — none of those fold (collapsing the agent's exposition would
// hide the very teaching the prose carries). Scene mounts are teaching activities too (handled
// separately on the mount op's `kind`). Kept as an explicit allow-list, not "interactive", because
// `ratify` is interactive chrome (a plan-approval, not a lesson step) — it must not fold the prior step.
const TEACHING_PREFAB_NAMES = new Set([
  "quiz",
  "editor",
  "flashcard",
  "worked-example",
  "exitticket",
  "explain-back",
  "execution-stepper",
  "animation-transport",
  "manipulable-param",
]);

// Whether a delivered mount op is a TEACHING ACTIVITY whose predecessor should fold when it lands
// (Phase 3d). True for ANY teaching activity — a scene mount or a teaching prefab — REGARDLESS of
// placement. The agent mounts a lesson's steps with MIXED placements (a worked-example to the focus
// STAGE, the next quiz to flow), so the fold must bridge BOTH regions: a flow-only check left a
// stage-placed prior squatting in the bounded stage while the next flow step stacked below it (the live
// gap). False for chrome (markdown PROSE/hint/statusbar/overview-map/ratify/output) — collapsing
// exposition would hide the teaching the prose carries. collapseActivity folds the prior wherever it
// lived (the bounded stage OR the transcript).
function isTeachingMount(op: Extract<CanvasOp, { type: "mount" }>): boolean {
  if (op.artifact.kind === "scene") return true;
  return op.artifact.kind === "prefab" && TEACHING_PREFAB_NAMES.has(op.artifact.name);
}

// Derive a ONE-LINE summary for a teaching activity from its OWN artifact (Phase 3d — no model, no new
// protocol signal): the prefab's learner-facing prompt (quiz/editor/worked-example/exit-ticket), the
// flashcard front, or the explain-back prompt; a generic gloss when the artifact carries no obvious label
// (a Scene root has no title field, so a flow scene folds to the generic "activity"). This is the text the
// folded "✓ <summary>" line shows where the full widget sat, so the transcript reads as a compact history
// of finished steps rather than a stack of full-size widgets.
function teachingSummaryOf(op: Extract<CanvasOp, { type: "mount" }>): string {
  if (op.artifact.kind === "prefab") {
    const props = (op.artifact.props ?? {}) as Record<string, unknown>;
    const label = props.prompt ?? props.front ?? props.title;
    if (typeof label === "string" && label.length > 0) return summarize(label);
  }
  return "activity";
}

// Clamp a derived summary to a single short line (Phase 3d): collapse internal whitespace/newlines and
// truncate so a long prompt never wraps the folded line into a multi-row block (which would defeat the
// "one line per finished step" compaction). The full prompt is gone with the widget; this is just a recall
// anchor for the learner scrolling back.
function summarize(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 72 ? `${oneLine.slice(0, 71)}…` : oneLine;
}

export type LiveDriverHandle = {
  // Resolves once the source ends (next() → undefined) or stop() is called.
  done: Promise<void>;
  // Drop out of the run loop (the renderer left the session). Idempotent.
  stop(): void;
  // The most-recently-mounted interactive artifact, for the host's Tab focus cycle (F-FOCUS).
  active(): Renderable | undefined;
  // Mount the renderer-side review-to-unlock pane for a quarantined component the daemon Refused in a
  // Restricted session (P1-6). apply() calls this on a delivered `review_component` op (the daemon's trigger);
  // exposed on the handle too so a test/host can drive the pane directly without a live daemon.
  reviewComponent(component: ReviewableComponent, onApproved?: () => void): void;
};

export class LiveDriver {
  // handle → the renderable that handle's mount op produced, so patch/unmount/step find it.
  private readonly mounted = new Map<string, Renderable>();
  // The most-recently-mounted INTERACTIVE artifact (F-FOCUS): the live driver focuses it on mount so a
  // keyboard learner can answer it, and the host's Tab key cycles focus back to it from the footer
  // input. Cleared when that artifact is unmounted so Tab never targets a dead renderable.
  private activeInteractive: Renderable | undefined;
  // The pinned overview-map when it is a LIVE revisit surface (G13/I3): the back-navigation surface
  // across the lesson. It is NOT an interactive lesson widget (a quiz/slider) — it is re-mounted on
  // every refresh like the status bar — so it must never CLOBBER an active lesson widget's place in the
  // Tab cycle. Instead `active()` falls back to it when no lesson widget holds the Tab target, so a
  // keyboard learner can Tab to the map to pick a prior Concept and [enter] to revisit. Cleared on
  // unmount of that handle. Display-only maps (no onRevisit / empty plan) never become a target.
  private revisitSurface: Renderable | undefined;
  private revisitHandle: string | undefined;
  // The judge-deferred verdict ids the driver has already mounted an explain-back for (P1-5), so polling
  // judgeDeferred again never stacks a second self-grade card on the same row. The daemon deletes the row
  // on judgeSelfGrade, so a resolved row never returns from a later poll — this only guards a re-poll
  // before the learner has graded.
  private readonly explainBackMounted = new Set<number>();
  // The pinned status-bar handle (P1-8): one cost-meter footer at a time, re-mounted on each refresh (the
  // footer holds one pinned bar — Shell.place replaces the footer's content). Tracked so a refresh replaces
  // rather than relies on the footer-replace alone, and teardown is explicit.
  private statusBarHandle: string | undefined;
  // The most recent FLOW teaching activity (Phase 3d — fold finished steps). When the NEXT flow teaching
  // activity mounts, this prior one collapses to its one-line summary in place — the production trigger
  // collapseActivity always lacked (closeActivity emits no CanvasOp; the NEXT mount is the signal the
  // renderer DOES see). Holds the prior step's mount handle (to find its renderable) and the summary
  // derived from its own artifact, so the fold needs no model and no new wire signal. Cleared when that
  // handle is unmounted/displaced, so a stale handle is never folded.
  private priorTeachingActivity: { handle: string; summary: string } | undefined;

  constructor(
    private readonly shell: Shell,
    private readonly client: DispatchClient,
    private readonly activity: ActivitySource,
    // The Generated Component seam (M2/M5). Absent → a generated_component op floors (the v0.1 behaviour:
    // the registry has no def for it, so resolveArtifact mounts a Floor), so a Shell with no component
    // support never crashes on a T3 op. Present → the live T3 path: load + supervise + admit + record.
    private readonly componentDeps?: ComponentDeps,
    // The client wall clock for the component_crash event's atMs (ADR-0010 client clock seam). Defaults
    // to a zero clock so a test without one still produces a deterministic event.
    private readonly clock: () => number = () => 0,
  ) {}

  // Apply one CanvasOp to the Shell. Pure dispatch on op type — each op mirrors the daemon route it
  // was delivered from. Synchronous: the only async work is a gate advance the learner triggers
  // LATER (inside the SceneGate), never here on delivery. A delivered op never moves protocol state.
  apply(op: CanvasOp): void {
    switch (op.type) {
      case "mount":
        // The degradation ladder must LAND even when the mount itself throws (CLAUDE.md: degradation
        // always lands, never a crash). A render-deferred shape — today `placement:"overlay"`, which
        // Shell.place/mountScene reject in v0.1, and even the registry's own Floor re-uses the failing
        // placement — would otherwise escape applyMount, reject the op-stream `done`, and END the loop
        // (no further mount/patch/step/unmount), crashing the whole live session. Catch it here, floor
        // the failed op to a visible markdown card with a guaranteed-renderable `flow` placement, and
        // let the stream continue. The mount Shell rejected left nothing under op.handle (place()
        // destroys the half-built renderable before throwing), so the floor maps cleanly to the handle.
        try {
          this.applyMount(op);
        } catch (e) {
          this.floorFailedMount(op, e);
        }
        break;
      case "patch":
        this.applyPatch(op);
        break;
      case "unmount":
        this.applyUnmount(op);
        break;
      case "step":
        this.applyStep(op);
        break;
      case "notice":
        // A TRANSIENT in-frame notice the daemon pushed straight to the live sink (not Canvas state):
        // the learner sees a system line — today the agent supervisor giving up after a crash loop, so
        // the frame shows an actionable error instead of an eternal "thinking…". showNotice clears the
        // thinking line itself. Never round-trips, never stored — just shown. A `persistent` notice
        // (the RESTRICTED indicator, ADR-0027) pins a banner that survives a focus-placement takeover
        // instead of scrolling away on the hidden transcript (dogfood: the learner never saw it).
        if (op.persistent) this.shell.showPersistentNotice(op.text, op.level);
        else this.shell.showNotice(op.text, op.level);
        break;
      case "trace":
        // A TRANSIENT reasoning trace the daemon pushed straight to the live sink (not Canvas state):
        // the model's live thinking, folded DIM under the "thinking…" line (THINKING-TRACES). The agent
        // throttled it; the daemon never journaled or stored it. showThinkingTrace renders it bounded
        // and shares the thinking line's lifecycle (cleared on the next mount). Never round-trips,
        // never stored — just shown. FOLDED BY DEFAULT (progress-UX design §2c): the raw model monologue
        // is dev-useful but learner-noise, so it surfaces only when TUITOR_SHOW_REASONING is set. The wire
        // still carries the trace (the daemon stays honest); the renderer just declines to draw it.
        if (process.env.TUITOR_SHOW_REASONING) this.shell.showThinkingTrace(op.text);
        break;
      case "tool":
        // A TRANSIENT tool-activity ping (progress-UX design §4): one dim row in the progress tree,
        // mutated in place start→end (✔/✖ on end). Pushed straight to the live sink, never journaled or
        // stored — a re-attaching renderer never re-sees a past tree.
        this.shell.showToolActivity(op);
        break;
      case "text":
        // A TRANSIENT streaming-prose ping: the tutor's final answer streaming as the one full-contrast
        // tail in the tree, destroyed/replaced by the journaled markdown card on the turn's mount. Pushed
        // straight to the live sink, never journaled or stored.
        this.shell.streamProse(op.text);
        break;
      case "usage":
        // A TRANSIENT live-usage ping: restamps the tree header's right-aligned usage cell (a MIRROR of
        // the in-flight usage; the durable cumulative number stays in the footer status bar). Pushed
        // straight to the live sink, never journaled or stored.
        this.shell.setLiveUsage(op.totalTokens, op.costUsd);
        break;
      case "review_component":
        // The review-to-unlock TRIGGER (P1-6; ADR-0019/0027): the daemon Refused a fresh quarantined T3 in
        // this Restricted session and pushed the source here, because the agent has no approveComponent tool
        // (C1) — the LEARNER must review it. Mount the review pane (reviewComponent is a no-op when the
        // component seam is off — a clean-session/test driver). On approval, wake the agent to re-mount the
        // now-approved component (it re-issues the same mount, which clears the in-memory approval envelope).
        this.reviewComponent(
          { name: op.name, version: op.version, source: op.source, trustPath: op.trustPath },
          () => void this.wakeForReMount(op.name, op.version),
        );
        break;
    }
  }

  // After the learner approves a reviewed component (P1-6), wake the agent to re-mount it: emit a
  // learner_message event (the immediate-wake kind), so the agent's next turn re-issues the same mount —
  // which now clears (the session approval envelope holds the reviewed source). The renderer is a client
  // and never mounts the component itself (the agent owns authoring; the renderer only reviews-to-unlock),
  // so a wake is the honest nudge. Loud on a transport failure — never swallowed (CLAUDE.md).
  private wakeForReMount(name: string, version: string): void {
    this.client
      .call({
        method: "emitEvent",
        params: {
          event: {
            kind: "learner_message",
            atMs: this.clock(),
            text: `I reviewed and approved the ${name}@${version} component — please show it now.`,
          },
        },
      })
      .catch((e) =>
        process.stderr.write(
          `re-mount wake after approving ${name}@${version} failed: ${String(e)}\n`,
        ),
      );
  }

  private applyMount(op: Extract<CanvasOp, { type: "mount" }>): void {
    // The agent has responded with something to show — clear the "thinking…" line (no-op if none).
    this.shell.setThinking(false);
    // A NEW mount is a fresh (incomplete) activity, so drop any lingering "[n] next part" hint from the
    // just-finished one — the felt-stuck affordance must never carry onto an un-attempted activity (the
    // symmetric reset to the per-prefab onComplete edge that raised it). A no-op when none is showing.
    this.shell.setNextPartHint(false);
    // A re-mount of a live handle (warm-resume snapshot after a delta, or the daemon re-sending)
    // replaces the old renderable rather than stacking a second under the same handle.
    this.dropHandle(op.handle);
    // Fold the PRIOR finished teaching step (Phase 3d): a NEW flow teaching activity mounting is the
    // signal the renderer sees that the prior one is done, so collapse it to its one-line summary in
    // place (collapseActivity) before the new one lands — the owner's "linked, not endless-scroll"
    // transcript. Guarded against folding a re-mount of the SAME handle against itself (warm resume).
    // The prior is RE-tracked below once the new activity is mounted.
    const isTeaching = isTeachingMount(op);
    if (
      isTeaching &&
      this.priorTeachingActivity &&
      this.priorTeachingActivity.handle !== op.handle
    ) {
      this.shell.collapseActivity(
        this.mounted.get(this.priorTeachingActivity.handle)?.id ?? "",
        this.priorTeachingActivity.summary,
      );
      this.mounted.delete(this.priorTeachingActivity.handle);
      this.priorTeachingActivity = undefined;
    }
    if (op.artifact.kind === "scene") {
      // A live Scene mount carries a real SceneGate so any forward gate advance round-trips through
      // Dispatch (the daemon enforces the gate — the renderer cannot fold past it). The handle on the
      // gate is the op's handle, so advanceStep names the same mount the daemon journaled.
      const gate = {
        client: this.client,
        handle: op.handle,
        activity: activityOf(this.activity),
      };
      // op.step is the authoritative fold a late-attach/warm-resume snapshot carries (the daemon's
      // MountState.step); the SceneRenderable restores straight to it (never through the gate check —
      // restoring a position the learner already reached is not advancing into a gate). A fresh delta
      // mount carries base (-1) or no step, so a normal live mount stays at base.
      const { renderable } = this.shell.mountScene(op.artifact.scene, gate, op.step, op.placement);
      this.mounted.set(op.handle, renderable);
      // A Scene walkthrough is interactive (next/prev, gate affordances). Track it as the Tab target
      // (F-FOCUS) so the host's Tab hands focus to it — but do NOT steal focus on mount. The footer
      // input stays the default text target (the learner types to the tutor; Tab drives a widget).
      // Auto-focusing on mount is what made the footer un-typeable until the learner clicked it.
      this.activeInteractive = renderable;
      // Track this flow scene as the prior teaching step so the NEXT teaching activity folds it (3d).
      if (isTeaching)
        this.priorTeachingActivity = { handle: op.handle, summary: teachingSummaryOf(op) };
      return;
    }
    // A Generated Component (M5; v0.3 prereqs §2): the daemon already cleared the mount at Dispatch (the
    // rung/restriction gate), so load + supervise it through the PluginHost rather than flooring it. Needs the
    // source/manifest on the op (the daemon carries them) AND the injected component seam; absent either,
    // it falls through to the Floor (a Shell with no component support, or a malformed op, degrades, never
    // crashes). The mount is async (dynamic import); kick it off and let the op stream continue.
    if (
      op.artifact.kind === "generated_component" &&
      op.artifact.source !== undefined &&
      op.artifact.manifest !== undefined &&
      this.componentDeps
    ) {
      // The component mount is async (dynamic import), so a throw inside it (e.g. a render-deferred
      // placement Shell.mountComponent rejects) escapes apply()'s synchronous catch as a rejection —
      // floor it here too so the degradation lands on this path as well, never an unhandled rejection.
      void this.applyComponentMount(op, {
        name: op.artifact.name,
        version: op.artifact.version,
        source: op.artifact.source,
        manifest: op.artifact.manifest,
        props: op.artifact.props,
      }).catch((e) => this.floorFailedMount(op, e));
      return;
    }
    // A prefab (or anything not a scene): resolve through the registry, validating props, and mount
    // through Shell.mount. On a miss (unknown name / bad props / a generated_component the v0.1
    // registry has no def for) `mountOn` mounts a Floor instead — a visible plain card, never a
    // crash (the degradation ladder's floor). Either way the live handle maps to the renderable.
    const resolved = resolveArtifact(op.artifact);
    // The explicit-continue wake (G10/G11): an exploratory prefab (manipulable-param / animation-
    // transport) advances by an explicit learner continue, not a graded answer, so no quiz_answered
    // wake fires for it. The driver owns the daemon mount handle AND the client clock the
    // widget_continue event needs (the prefab owns neither), so it builds the closure here and the
    // prefab calls it on the learner's continue. COALESCES at the daemon (the wake policy), like the
    // mechanical advance it is. Wired for every interactive prefab; only the exploratory ones use it.
    const onContinue = resolved.interactive ? () => this.emitWidgetContinue(op.handle) : undefined;
    // The completion-edge (felt-stuck forward affordance): a graded prefab fires this ONCE when it crosses
    // into its terminal state, so the shell surfaces the "[n] next part →" hint beside the input. Wired for
    // every interactive prefab (the exploratory ones never fire it — they advance on the live [enter]
    // continue, not a graded-done edge); a fresh mount clears it again (applyMount top). No new wake path —
    // pressing [n] still calls the onContinue above → widget_continue → the agent mounts the next rung.
    const onComplete = resolved.interactive ? () => this.shell.setNextPartHint(true) : undefined;
    // The revisit wake (G13/I3): the persistent overview-map is the back-navigation surface across the
    // lesson — selecting a prior Concept re-opens it. The renderer cannot re-author a past Concept's
    // widgets, so a revisit wakes the agent (the driver owns the clock the event needs). Wired only for
    // the overview-map (the only revisit surface); other prefabs ignore it.
    const onRevisit =
      op.artifact.kind === "prefab" && op.artifact.name === "overview-map"
        ? (concept: string) => this.wakeForRevisit(concept)
        : undefined;
    const { renderable } = resolved.mountOn(
      this.shell,
      op.placement,
      onContinue,
      onRevisit,
      onComplete,
    );
    this.mounted.set(op.handle, renderable);
    // The overview-map as a LIVE revisit surface (G13/I3): it is focusable and key-handling only when
    // onRevisit is wired AND its renderable took focusable (a non-empty plan). It is re-mounted on every
    // refresh like the status bar, so it must NOT be tracked as `activeInteractive` (that would steal the
    // Tab target from an active lesson widget on each refresh). Track it as the distinct revisit surface
    // `active()` falls back to — so a keyboard learner can Tab to the pinned map to go back across the
    // lesson, without ever clobbering a focused quiz/slider. A display-only map (no onRevisit / empty
    // plan) is not focusable, so it is never a target.
    if (onRevisit !== undefined && renderable.focusable) {
      this.revisitSurface = renderable;
      this.revisitHandle = op.handle;
    }
    // Track the most-recently-mounted INTERACTIVE artifact as the Tab target (F-FOCUS), but do NOT
    // steal focus on mount: the footer input is the default text target so the learner can always type
    // to the tutor; Tab hands focus to the live widget to answer it. (A passive display — markdown, the
    // status bar, a run-output card, a Floor — never becomes the Tab target.)
    if (resolved.interactive) {
      this.activeInteractive = renderable;
    }
    // Track this flow teaching prefab as the prior step so the NEXT teaching activity folds it (3d). A
    // floored mount keeps its handle out of the fold chain (it is an error card, not a finished step).
    if (isTeaching && !resolved.floored) {
      this.priorTeachingActivity = { handle: op.handle, summary: teachingSummaryOf(op) };
    }
  }

  // Emit the learner's explicit continue from an exploratory widget as a widget_continue event (G10/
  // G11). The SAME emitEvent path component_crash uses, with the daemon mount handle so the agent
  // knows which surface the learner finished with and the client clock for atMs (the prefab owns
  // neither). The daemon COALESCES it (the wake policy) — a mechanical advance, not an urgent message.
  // Fire-and-forget like the prefab's own Dispatch calls, but a transport failure is surfaced loudly to
  // stderr rather than swallowed (CLAUDE.md: never swallow errors) — the wake matters for the advance.
  private emitWidgetContinue(handle: string): void {
    this.client
      .call({
        method: "emitEvent",
        params: { event: { kind: "widget_continue", atMs: this.clock(), handle } },
      })
      .catch((e) =>
        process.stderr.write(`widget_continue emitEvent failed for ${handle}: ${String(e)}\n`),
      );
  }

  // Wake the agent to re-open a prior Concept the learner picked on the overview-map (G13/I3 — back-
  // navigation across the lesson). The renderer cannot re-author a past Concept's widgets (the agent
  // owns authoring; the transcript is append-only), so a revisit is the same immediate-wake learner_message
  // the review-to-unlock re-mount uses — naming the Concept by its durable id so the agent re-opens the
  // right one. Fire-and-forget, but a transport failure is surfaced loudly to stderr, never swallowed
  // (CLAUDE.md) — the wake is the whole revisit.
  private wakeForRevisit(concept: string): void {
    this.client
      .call({
        method: "emitEvent",
        params: {
          event: {
            kind: "learner_message",
            atMs: this.clock(),
            text: `Let's revisit the "${concept}" concept — please re-open it so I can review it.`,
          },
        },
      })
      .catch((e) =>
        process.stderr.write(`revisit wake for concept ${concept} failed: ${String(e)}\n`),
      );
  }

  // The degradation floor for a mount that THREW (apply's catch): a render-deferred placement, a
  // Shell-layer throw — anything that escaped applyMount. Mount a visible markdown card naming the
  // failure with a guaranteed-renderable `flow` placement (never re-using the failed op.placement,
  // which is what threw), mapped to the op's handle so a later patch/unmount finds it. Loud to stderr
  // so the failure is diagnosable, never swallowed — but the session keeps running. The half-built
  // renderable the Shell rejected is already destroyed (place() destroys it before throwing), so this
  // never stacks on a live one. Never throws itself: a markdown+flow mount is the irreducible floor.
  private floorFailedMount(op: Extract<CanvasOp, { type: "mount" }>, e: unknown): void {
    process.stderr.write(`mount of handle ${op.handle} failed, floored: ${String(e)}\n`);
    this.dropHandle(op.handle);
    const { renderable } = this.shell.mount(
      markdownPrefab,
      { text: `**(could not render an artifact)**\n\n${String(e)}` },
      "flow",
    );
    this.mounted.set(op.handle, renderable);
  }

  // Load + supervise + admit a Generated Component (M2/M5). The PluginHost owns the load and crash
  // supervision; the Shell places its stable root box and tracks it for teardown. The injected `report`
  // turns a crash into a component_crash EVENT (emitEvent) so the traceback reaches the agent's next
  // Digest, plus a recordComponentCrash so the library demotes a repeatedly-crashing blessed component.
  // On a clean mount: recordComponentMount (the reuse counter), then run the admission gates and submit
  // the verdict via recordAdmission (so `tuitor bless` can later verify it with no renderer, M2).
  private async applyComponentMount(
    op: Extract<CanvasOp, { type: "mount" }>,
    component: {
      name: string;
      version: string;
      source: string;
      manifest: Manifest;
      props?: Record<string, unknown>;
    },
  ): Promise<void> {
    const deps = this.componentDeps;
    if (!deps) return;
    const id = `${component.name}@${component.version}`;
    const report = (crash: ComponentCrash): void => {
      // The crash reaches the agent's next Digest as an immediate-wake component_crash event (M5), and
      // the library's crash counter so a repeatedly-crashing blessed component demotes (recordComponentCrash).
      // Fire-and-forget on the happy path, but a transport failure on EITHER call gates the repair/demotion
      // path, so surface it loudly to stderr rather than swallowing it (CLAUDE.md: never swallow errors).
      this.client
        .call({
          method: "emitEvent",
          params: {
            event: {
              kind: "component_crash",
              atMs: this.clock(),
              handle: crash.handle,
              name: crash.name,
              version: crash.version,
              phase: crash.phase,
              traceback: crash.traceback,
            },
          },
        })
        .catch((e) =>
          process.stderr.write(`component_crash emitEvent failed for ${id}: ${String(e)}\n`),
        );
      this.client
        .call({ method: "recordComponentCrash", params: { id } })
        .catch((e) =>
          process.stderr.write(`recordComponentCrash failed for ${id}: ${String(e)}\n`),
        );
    };
    const { renderable, host } = await this.shell.mountGeneratedComponent(
      {
        name: component.name,
        version: component.version,
        source: component.source,
        manifest: component.manifest,
        props: component.props,
      },
      op.placement,
      {
        handle: op.handle,
        report,
        load: deps.load,
        // A declared event the component emitted. v0.3 has no event kind for a generic component
        // emission, so it is dropped here (the PluginHost already filtered undeclared ones and counts
        // them as accident telemetry); a future event kind gives these a wake-economy home. Kept as an
        // explicit no-op rather than silently unwired, so the seam is honest about not forwarding yet.
        sink: () => {},
      },
    );
    this.mounted.set(op.handle, renderable);
    // A crash at load/mount already floored the pane (report fired); a clean mount records the reuse and
    // runs admission. A Generated Component is interactive by nature — focus it so a keyboard learner
    // can drive it (F-FOCUS), unless it floored.
    if (host.isFloored()) return;
    // Track as the Tab target, but keep the footer the default focus (see applyMount — no focus steal).
    this.activeInteractive = renderable;
    this.client
      .call({ method: "recordComponentMount", params: { id } })
      .catch((e) => process.stderr.write(`recordComponentMount failed for ${id}: ${String(e)}\n`));
    if (deps.admit !== false) void this.runAdmission(id, component);
  }

  // Run the bless admission gates against a freshly-mounted Generated Component in the live renderer and
  // submit the verdict to the daemon (M2). The render-dependent gates run here (the renderer owns the
  // render loop); recordAdmission stores the verdict + thumbnail so `tuitor bless` verifies it without a
  // renderer. Never throws — a gate-runner failure leaves no stored verdict, so bless honestly Refuses
  // ("no admission on record") rather than silently passing; the failure is surfaced to stderr (not
  // swallowed) so it is diagnosable, while the session keeps running (the mount already succeeded).
  private async runAdmission(
    id: string,
    component: { name: string; version: string; source: string; manifest: Manifest },
  ): Promise<void> {
    const deps = this.componentDeps;
    if (!deps) return;
    try {
      const { result, snapshot } = await admitComponent(this.shell.renderer, component, deps.load);
      await this.client.call({
        method: "recordAdmission",
        params: { id, result, ...(snapshot ? { snapshot } : {}) },
      });
    } catch (e) {
      process.stderr.write(
        `admission for ${id} failed (bless will Refuse until re-run): ${String(e)}\n`,
      );
    }
  }

  // The live widget the host's Tab key cycles focus to (F-FOCUS) — the most-recently-mounted
  // interactive artifact, else the pinned overview-map revisit surface (G13/I3) when one is live so the
  // learner can Tab to it to go back across the lesson, else undefined (Tab keeps the footer focused). A
  // lesson widget always wins the Tab target; the revisit map is the fallback so it never steals focus
  // from a live quiz/slider yet stays reachable when none holds it.
  active(): Renderable | undefined {
    return this.activeInteractive ?? this.revisitSurface;
  }

  // Mount the renderer-side review-to-unlock pane for a quarantined Generated Component the daemon Refused
  // in a Restricted session (P1-6; ADR-0019/0027). This is the human review gate: the pane shows the
  // component's identity + FULL source, and on [y] calls `approveComponent` (the renderer-only route) to
  // add it to this session's in-memory approval envelope — so the agent's next mount of the same source
  // clears, instead of T3 being dead in exactly the sessions where the trust ladder matters. `onApproved`
  // fires once the human approves (and the daemon accepted), so the host can ask the agent to re-mount (or
  // a test can assert the approval landed). The keyboard learner can drive it (it is the Tab target). A
  // no-op when no component seam is wired or `review` is off — nothing can be reviewed-to-unlock then, so a
  // clean-session/test driver never surfaces the pane. ADR-0019: a fresh T3 is reviewed every time (the
  // approval is session-scoped, dropped at close — the daemon persists no approved-hash).
  reviewComponent(component: ReviewableComponent, onApproved?: () => void): void {
    if (!this.componentDeps || this.componentDeps.review === false) return;
    // The pane replaces the thinking line (the agent's mount was Refused, so the wait is over) and lands
    // in the transcript flow where the learner reads it.
    this.shell.setThinking(false);
    const { renderable } = this.shell.mount(componentReviewPrefab, {
      name: component.name,
      version: component.version,
      source: component.source,
      trustPath: component.trustPath,
      onResolve: (approved) => {
        // The verdict is in — tear the pane down (it must not linger as a stale Tab target) and, on
        // approve, fire the callback so the host re-drives the now-approved mount. A decline leaves the
        // canvas as it was (the agent never mounted anything; nothing to undo).
        this.shell.unmount(renderable.id);
        if (this.activeInteractive === renderable) this.activeInteractive = undefined;
        if (approved) onApproved?.();
      },
    });
    // The review pane takes keys (y/N) — track it as the Tab target so a keyboard learner can drive it,
    // without stealing focus from the footer (F-FOCUS, like every interactive mount).
    this.activeInteractive = renderable;
  }

  // Mount the explain-back self-grade card for every below-confidence judged verdict (P1-5). When the
  // judge graded an explain-back below its confidence floor it DEFERS to the learner (doc 6 §8 dec 4):
  // the row carries the judge's notes and waits for the learner's own verdict — but until now nothing
  // read `judgeDeferred` to surface it, so the self-grade producer end was dead. This is that producer:
  // poll the persisted defer queue, and for each row the judge graded-and-deferred (notes present), fetch
  // the Item's prompt and mount the explain-back prefab — the learner reads the judge's rationale and
  // self-grades through judgeSelfGrade (the daemon resolves the row, records the self_asserted attempt).
  // A row with NO notes is the judge's own queue (not yet graded) — skipped; the keyless-deployment case
  // (no judge child) means every explain-back ALWAYS defers, so those rows arrive with notes and surface
  // here (review never waits on a model). Idempotent: a re-poll never stacks a second card on the same row
  // (explainBackMounted), and a resolved row is gone from the queue. Returns the count mounted this pass
  // (a test/host reads it). Loud on a read failure — never swallowed (CLAUDE.md).
  async mountDeferredExplainBacks(): Promise<number> {
    const res = (await this.client.call({ method: "judgeDeferred", params: {} })).result;
    if (res.outcome === "refusal") {
      throw new Error(`judgeDeferred refused: ${res.refusal.reason}`);
    }
    if (res.outcome === "error") {
      throw new Error(`judgeDeferred failed: ${res.error.message}`);
    }
    const deferred = JudgeDeferred.array().parse(res.value);
    let mounted = 0;
    for (const row of deferred) {
      // Only a row the judge graded-and-deferred (notes present) is the learner's to self-grade; a
      // notes-less row is still the judge's. Never a second card on a row already shown.
      if (!row.notes || this.explainBackMounted.has(row.id)) continue;
      // CLAIM the row SYNCHRONOUSLY, before the await below — the host fires this fire-and-forget on
      // EVERY mount op, and a single pi turn emits multiple mounts (the widget mount + the prose card),
      // so two mountDeferredExplainBacks() runs can interleave. If the claim came AFTER `await
      // fetchItem`, both passes would clear the has()-guard before either added the id and BOTH would
      // mount a self-grade card for one verdict — grading one deletes the row, the duplicate then
      // refuses on judgeSelfGrade (no deferred judge row). Claiming first makes the guard race-free.
      this.explainBackMounted.add(row.id);
      const item = await this.fetchItem(row.item);
      // The explain-back prompt is the Item's learner-facing prompt; a vanished Item degrades to naming
      // the item id (never a crash, never an empty prompt).
      const prompt = item?.prompt ?? `explain-back for ${row.item}`;
      const { renderable } = this.shell.mount(explainBackPrefab, {
        verdictId: row.id,
        prompt,
        response: row.response,
        notes: row.notes.rationale,
        misconceptions: row.notes.misconceptions,
      });
      // (row.id was already claimed in explainBackMounted before the await above — race-free.)
      // The self-grade card takes keys ([1]/[2]) — the Tab target like any interactive mount, no focus
      // steal (F-FOCUS).
      this.activeInteractive = renderable;
      mounted += 1;
    }
    return mounted;
  }

  // Read one Item's full record (for its prompt) through the itemState route. Returns undefined for a
  // vanished Item (a null result), so the caller degrades rather than crashing.
  private async fetchItem(item: string): Promise<Item | undefined> {
    const res = (await this.client.call({ method: "itemState", params: { item } })).result;
    if (res.outcome !== "ok" || res.value === null) return undefined;
    return res.value as Item;
  }

  // Surface the durable cumulative cost meter in the pinned footer (P1-8). The write side (the agent's
  // per-turn reportUsage → the daemon's session cumulative) was wired but the read side was dead — nothing
  // read `sessionUsage` and the status-bar prefab was never mounted live, so the cost meter was computed
  // but unsurfaced. This is that read side: pull the session's cumulative usage and (re-)mount the
  // status-bar prefab pinned, reusing the existing prefab (NOT a duplicate). The live in-flight number
  // still ticks in the progress-tree header (the transient mirror from P0); THIS is the durable footer
  // total. The cost cell is the load-bearing surface; mastery/review-debt are not host-supplied here
  // (no caller ever fed them), so the bar shows them empty until a caller genuinely feeds them. A review
  // session that spent nothing reads zero usage; the bar shows tokens only when the adapter priced the
  // turn (the prefab omits a fabricated $0). Loud on a read failure — never swallowed.
  async refreshCostMeter(): Promise<void> {
    const res = (await this.client.call({ method: "sessionUsage", params: {} })).result;
    if (res.outcome === "refusal") {
      throw new Error(`sessionUsage refused: ${res.refusal.reason}`);
    }
    if (res.outcome === "error") {
      throw new Error(`sessionUsage failed: ${res.error.message}`);
    }
    const usage = SessionUsage.parse(res.value);
    // A zero-usage session (review, or before the first turn) shows no token cell — the prefab omits the
    // meter when `usage` is absent, never a fabricated "0 tok". Only fold a real spend onto the bar.
    const meter =
      usage.totalTokens > 0
        ? {
            totalTokens: usage.totalTokens,
            ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
          }
        : undefined;
    if (this.statusBarHandle) {
      const prior = this.mounted.get(this.statusBarHandle);
      if (prior) {
        this.shell.unmount(prior.id);
        this.mounted.delete(this.statusBarHandle);
      }
    }
    const handle = "live:statusbar";
    const { renderable } = this.shell.mount(
      statusBarPrefab,
      {
        mastery: [],
        reviewDebt: 0,
        ...(meter ? { usage: meter } : {}),
      },
      "pinned",
    );
    this.mounted.set(handle, renderable);
    this.statusBarHandle = handle;
  }

  // Drive the pinned plan SPINE from the AUTHORITATIVE syllabus (Phase 3c — the review found setSpine had
  // zero production callers, so the spine stayed collapsed at height 0 in a real `tuitor learn` session even
  // though the shell capability + unit tests were correct). This is the read side the host wires (live.ts):
  // after a syllabus-mutating tool op (proposeSyllabus/ratifySyllabus/progressSyllabus) the daemon's arc has
  // moved, so read `syllabusState` and re-stamp the shell's own you-are-here rail with its ratified entries +
  // `current`. The `track` is a placeholder — the route resolves the session's own Track when the slug is
  // unknown (dispatch.ts: the agent can't name the slug either, so the route falls back to trackOfSession),
  // which is the SAME read the agent's overview-map already makes every turn, so it surfaces no new taint.
  // setSpine collapses the rail to zero height for an empty/un-ratified arc, so a no-plan session is unchanged.
  // Loud on a read failure — never swallowed (CLAUDE.md). The spine is display-only (no revisit wake), so it
  // never steals the Tab target from a live widget.
  async refreshSpine(): Promise<void> {
    const res = (await this.client.call({ method: "syllabusState", params: { track: "live" } }))
      .result;
    if (res.outcome === "refusal") {
      throw new Error(`syllabusState refused: ${res.refusal.reason}`);
    }
    if (res.outcome === "error") {
      throw new Error(`syllabusState failed: ${res.error.message}`);
    }
    const state = SyllabusState.parse(res.value);
    this.shell.setSpine(state.entries, state.current);
  }

  private applyPatch(op: Extract<CanvasOp, { type: "patch" }>): void {
    const r = this.mounted.get(op.handle);
    // A patch for a handle we never mounted (out-of-order delivery) or one that isn't a live Scene
    // (a patch op only ever targets a Scene) is dropped — never a crash on bad/early delivery.
    if (r instanceof SceneRenderable) r.applyPatch(op.patch);
  }

  private applyUnmount(op: Extract<CanvasOp, { type: "unmount" }>): void {
    const r = this.mounted.get(op.handle);
    if (!r) return;
    this.shell.unmount(r.id);
    this.mounted.delete(op.handle);
    // Drop the Tab target if it was this artifact, so Tab never focuses a destroyed renderable.
    if (this.activeInteractive === r) this.activeInteractive = undefined;
    if (this.revisitSurface === r) {
      this.revisitSurface = undefined;
      this.revisitHandle = undefined;
    }
    // Forget a folded-step handle the daemon unmounted, so the next teaching mount never folds a gone
    // renderable (Phase 3d).
    if (this.priorTeachingActivity?.handle === op.handle) this.priorTeachingActivity = undefined;
  }

  // A delivered `step` op is the wake-economy ECHO of an authoritative advanceStep the daemon already
  // committed — fold a passive renderer to that position to stay in sync. It does NOT round-trip:
  // this is delivery, not a learner action, and re-routing it through advanceStep would double-apply
  // (and could re-gate). The local fold (folds backward and forward freely) is exactly the sync.
  private applyStep(op: Extract<CanvasOp, { type: "step" }>): void {
    const r = this.mounted.get(op.handle);
    if (r instanceof SceneRenderable) r.foldTo(op.step);
  }

  private dropHandle(handle: string): void {
    const r = this.mounted.get(handle);
    if (!r) return;
    this.shell.unmount(r.id);
    this.mounted.delete(handle);
    // A re-mount of the pinned revisit map (a refresh re-mount drops the prior renderable first):
    // forget the stale handle so `active()` never returns a destroyed map. The fresh mount re-sets it
    // when it is again a live revisit surface; a display-only re-mount leaves it cleared.
    if (this.revisitHandle === handle) {
      this.revisitSurface = undefined;
      this.revisitHandle = undefined;
    }
    // A re-mount/displacement of the tracked prior teaching step drops its stale handle from the fold
    // chain (the caller re-tracks it after the fresh mount when still a teaching activity) (Phase 3d).
    if (this.priorTeachingActivity?.handle === handle) this.priorTeachingActivity = undefined;
  }
}

// An after-each-op hook the host wires onto the run loop (P1-5/P1-8). Called with the op just applied and
// the driver, so the live CLI can drive the cost-meter footer (refreshCostMeter on a usage turn) and the
// explain-back self-grade producer (mountDeferredExplainBacks after a turn) at a natural cadence WITHOUT
// coupling those reads into apply() — a unit test that pushes a bare op stream (no host, no socket) never
// triggers them. Errors it throws/rejects are the host's to surface; the loop does not await it.
export type OnAppliedOp = (op: CanvasOp, driver: LiveDriver) => void;

// Run a driver against a source until the stream ends or stop() is called — the live analogue of
// drivePlayback. Each op is applied as it arrives; the loop ends when `next()` resolves to undefined
// (session closed) or stop() flips the latch. A source error rejects `done` (loud, never swallowed).
export function driveLive(
  shell: Shell,
  client: DispatchClient,
  source: CanvasSource,
  activity: ActivitySource,
  componentDeps?: ComponentDeps,
  clock: () => number = () => 0,
  onApplied?: OnAppliedOp,
): LiveDriverHandle {
  const driver = new LiveDriver(shell, client, activity, componentDeps, clock);
  let stopped = false;
  let resolveDone: () => void = () => {};
  let rejectDone: (e: unknown) => void = () => {};
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  (async () => {
    try {
      while (!stopped) {
        const op = await source.next();
        if (stopped || op === undefined) break;
        driver.apply(op);
        onApplied?.(op, driver);
      }
      resolveDone();
    } catch (e) {
      rejectDone(e);
    }
  })();
  return {
    done,
    stop: () => {
      stopped = true;
      resolveDone();
    },
    active: () => driver.active(),
    reviewComponent: (component, onApproved) => driver.reviewComponent(component, onApproved),
  };
}

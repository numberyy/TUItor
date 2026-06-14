import type { Renderable } from "@opentui/core";
import type { CanvasOp, Manifest } from "@tuitor/schemas";
import { admitComponent } from "./admission";
import type { DispatchClient } from "./client";
import type { ComponentCrash, GeneratedComponentModule } from "./plugin-host";
import { resolveArtifact } from "./registry";
import { SceneRenderable } from "./scene";
import type { Shell } from "./shell";

// How the live driver loads, supervises, and admits a Generated Component (M2/M5). Injected so a test
// stands a fixture module + a recording report in for the real `import()` + emitEvent. `load` is the
// PluginHost dynamic-import seam; `admit` defaults on (the renderer runs the bless gates and the driver
// submits the verdict via recordAdmission) but a test can turn it off to isolate the mount/crash path.
export type ComponentDeps = {
  load: (source: string) => Promise<GeneratedComponentModule>;
  admit?: boolean;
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

export type LiveDriverHandle = {
  // Resolves once the source ends (next() → undefined) or stop() is called.
  done: Promise<void>;
  // Drop out of the run loop (the renderer left the session). Idempotent.
  stop(): void;
  // The most-recently-mounted interactive artifact, for the host's Tab focus cycle (F-FOCUS).
  active(): Renderable | undefined;
};

export class LiveDriver {
  // handle → the renderable that handle's mount op produced, so patch/unmount/step find it.
  private readonly mounted = new Map<string, Renderable>();
  // The most-recently-mounted INTERACTIVE artifact (F-FOCUS): the live driver focuses it on mount so a
  // keyboard learner can answer it, and the host's Tab key cycles focus back to it from the footer
  // input. Cleared when that artifact is unmounted so Tab never targets a dead renderable.
  private activeInteractive: Renderable | undefined;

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
        this.applyMount(op);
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
        // thinking line itself. Never round-trips, never stored — just shown.
        this.shell.showNotice(op.text, op.level);
        break;
      case "trace":
        // A TRANSIENT reasoning trace the daemon pushed straight to the live sink (not Canvas state):
        // the model's live thinking, folded DIM under the "thinking…" line (THINKING-TRACES). The agent
        // throttled it; the daemon never journaled or stored it. showThinkingTrace renders it bounded
        // and shares the thinking line's lifecycle (cleared on the next mount). Never round-trips,
        // never stored — just shown.
        this.shell.showThinkingTrace(op.text);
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
    }
  }

  private applyMount(op: Extract<CanvasOp, { type: "mount" }>): void {
    // The agent has responded with something to show — clear the "thinking…" line (no-op if none).
    this.shell.setThinking(false);
    // A re-mount of a live handle (warm-resume snapshot after a delta, or the daemon re-sending)
    // replaces the old renderable rather than stacking a second under the same handle.
    this.dropHandle(op.handle);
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
      return;
    }
    // A Generated Component (M5; v0.3 prereqs §2): the daemon already cleared the mount at Dispatch (the
    // rung/taint gate), so load + supervise it through the PluginHost rather than flooring it. Needs the
    // source/manifest on the op (the daemon carries them) AND the injected component seam; absent either,
    // it falls through to the Floor (a Shell with no component support, or a malformed op, degrades, never
    // crashes). The mount is async (dynamic import); kick it off and let the op stream continue.
    if (
      op.artifact.kind === "generated_component" &&
      op.artifact.source !== undefined &&
      op.artifact.manifest !== undefined &&
      this.componentDeps
    ) {
      void this.applyComponentMount(op, {
        name: op.artifact.name,
        version: op.artifact.version,
        source: op.artifact.source,
        manifest: op.artifact.manifest,
      });
      return;
    }
    // A prefab (or anything not a scene): resolve through the registry, validating props, and mount
    // through Shell.mount. On a miss (unknown name / bad props / a generated_component the v0.1
    // registry has no def for) `mountOn` mounts a Floor instead — a visible plain card, never a
    // crash (the degradation ladder's floor). Either way the live handle maps to the renderable.
    const resolved = resolveArtifact(op.artifact);
    const { renderable } = resolved.mountOn(this.shell, op.placement);
    this.mounted.set(op.handle, renderable);
    // Track the most-recently-mounted INTERACTIVE artifact as the Tab target (F-FOCUS), but do NOT
    // steal focus on mount: the footer input is the default text target so the learner can always type
    // to the tutor; Tab hands focus to the live widget to answer it. (A passive display — markdown, the
    // status bar, a run-output card, a Floor — never becomes the Tab target.)
    if (resolved.interactive) {
      this.activeInteractive = renderable;
    }
  }

  // Load + supervise + admit a Generated Component (M2/M5). The PluginHost owns the load and crash
  // supervision; the Shell places its stable root box and tracks it for teardown. The injected `report`
  // turns a crash into a component_crash EVENT (emitEvent) so the traceback reaches the agent's next
  // Digest, plus a recordComponentCrash so the library demotes a repeatedly-crashing blessed component.
  // On a clean mount: recordComponentMount (the reuse counter), then run the admission gates and submit
  // the verdict via recordAdmission (so `tuitor bless` can later verify it with no renderer, M2).
  private async applyComponentMount(
    op: Extract<CanvasOp, { type: "mount" }>,
    component: { name: string; version: string; source: string; manifest: Manifest },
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
  // interactive artifact, or undefined when none is live (so Tab just keeps the footer focused).
  active(): Renderable | undefined {
    return this.activeInteractive;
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
  }
}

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
  };
}

import type { Renderable } from "@opentui/core";
import type { CanvasOp } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { resolveArtifact } from "./registry";
import { SceneRenderable } from "./scene";
import type { Shell } from "./shell";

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
    }
  }

  private applyMount(op: Extract<CanvasOp, { type: "mount" }>): void {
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
      // A Scene walkthrough is interactive (next/prev, gate affordances), so a keyboard learner can
      // drive it the moment it lands — focus it (F-FOCUS). opentui 0.4.1 has no Tab traversal, so the
      // driver hands focus to the freshest interactive mount; the host's Tab cycles it back to the footer.
      this.activeInteractive = renderable;
      this.shell.focus(renderable.id);
      return;
    }
    // A prefab (or anything not a scene): resolve through the registry, validating props, and mount
    // through Shell.mount. On a miss (unknown name / bad props / a generated_component the v0.1
    // registry has no def for) `mountOn` mounts a Floor instead — a visible plain card, never a
    // crash (the degradation ladder's floor). Either way the live handle maps to the renderable.
    const resolved = resolveArtifact(op.artifact);
    const { renderable } = resolved.mountOn(this.shell, op.placement);
    this.mounted.set(op.handle, renderable);
    // Focus the most-recently-mounted INTERACTIVE artifact so a keyboard learner can answer it without
    // a mouse click (F-FOCUS) — opentui 0.4.1 autofocuses only on mouse-click. A passive display
    // (markdown, the status bar, a run-output card, a Floor) never steals focus from a live widget.
    if (resolved.interactive) {
      this.activeInteractive = renderable;
      this.shell.focus(renderable.id);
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
): LiveDriverHandle {
  const driver = new LiveDriver(shell, client, activity);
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

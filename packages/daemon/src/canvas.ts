import {
  type ArtifactKind,
  applyScenePatch,
  CANVAS_VERSION,
  type CanvasSnapshot,
  type MountArtifact,
  type MountState,
  type Placement,
  type Refusal,
  type Scene,
  type ScenePatch,
} from "@tuitor/schemas";
import type { Result } from "./registrar";

// The Canvas (CONTEXT; doc 6 §2): the single door for mounting any of the three Tiers, and
// the owner of the fallback chain. tuitord owns the *policy and state* — which artifacts are
// mounted under which session, where, and (for a Scene) at what patch revision; the renderer
// executes the actual render and T3 code (doc 6 cross-cutting diagram). The agent's
// vocabulary is just `mount` / `patch` / `unmount` / `snapshot` over the tagged Artifact
// union; the Scene interpreter and the (v0.3) T3 supervisor are adapters behind this seam.
//
// The taint check is NOT here — it runs at Dispatch before any mount reaches the Canvas
// (CONTEXT: "Taint is checked at Dispatch, before any Tier logic runs"; doc 6 §7). The Canvas
// trusts that a `mount` it receives already cleared trust policy. Pedagogy and trust live in
// preconditions upstream; the Canvas is pure mount/state mechanics.

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}
function refuse<T>(
  refused: string,
  reason: string,
  permitted: Refusal["permitted"] = [],
): Result<T> {
  return { ok: false, refusal: { refused, reason, permitted } };
}

// One live mount's full state: the daemon keeps the full MountArtifact it was handed so a warm
// resume can re-mount it exactly (ADR-0013) — a Prefab's name+props, or a Scene's live tree.
// For a Scene the `scene` slot is the patched tree (kept in sync with the artifact so patches
// apply against real state and `snapshot` echoes the running version); for a Prefab the artifact
// carries the props the renderer re-seeds from. The renderer still owns prefab interaction — the
// daemon never re-derives props, it just hands back what it was given.
type Mount = {
  handle: string;
  kind: ArtifactKind;
  placement: Placement;
  artifact: MountArtifact;
  scene?: Scene;
  sceneVersion: number;
  // The step a Scene walkthrough is folded to (-1 = before any step, the base state). Moved
  // only by advanceStep (gate-checked); 0 for a non-Scene mount, where it is unused.
  step: number;
};

export class Canvas {
  // Per-session mount tables, keyed by caller-supplied handle. Sessions are isolated: a
  // handle in one session never names a mount in another (a snapshot is per-session, like
  // every other piece of session state).
  private readonly bySession = new Map<string, Map<string, Mount>>();

  private table(session: string): Map<string, Mount> {
    let t = this.bySession.get(session);
    if (!t) {
      t = new Map();
      this.bySession.set(session, t);
    }
    return t;
  }

  // Mount an Artifact at a placement under a caller-supplied handle. `focus` is schema-valid
  // but render-deferred (doc 6 §2 decision 2; roadmap 01) — mounting it returns a Refusal
  // naming v0.3, never a crash; the other three placements mount. A handle identifies exactly
  // one live mount: remounting an in-use handle is Refused (unmount first) rather than
  // silently clobbering state a patch may still be addressing — decided here (the docs are
  // silent), noted, and tested.
  mount(
    session: string,
    handle: string,
    artifact: MountArtifact,
    placement: Placement,
  ): Result<MountState> {
    if (placement === "focus") {
      return refuse(
        "mount",
        "the `focus` placement is schema-complete but render-deferred (v0.3)",
        [{ method: "mount", description: "placement flow|pinned|overlay render in v0.1" }],
      );
    }
    const table = this.table(session);
    if (table.has(handle)) {
      return refuse("mount", `handle ${handle} is already mounted; unmount it first`, [
        { method: "unmount", description: `release handle ${handle} before remounting` },
      ]);
    }
    const mount: Mount = {
      handle,
      kind: artifact.kind,
      placement,
      artifact,
      sceneVersion: artifact.kind === "scene" ? 1 : 0,
      // A Scene mounts at its base state (-1, before any step); next/prev walk from there.
      step: -1,
      ...(artifact.kind === "scene" ? { scene: artifact.scene } : {}),
    };
    table.set(handle, mount);
    return ok(stateOf(mount));
  }

  // Apply a JSON-Patch to a mounted Scene. Patch against a nonexistent mount, against a
  // non-Scene mount, or against a path that does not resolve each Refuse (never a silent
  // no-op); the renderer applies the same ops incrementally, so daemon and renderer agree on
  // the post-patch tree. On success the running version bumps so `snapshot` echoes "scene vN".
  //
  // A patch may only edit the renderable tree (`/root`): the authored step program (`/steps`
  // and its gates) is immutable via patch, set once at mount, re-authored only by re-mounting
  // (ADR-0005 — pedagogy in the protocol). Without this, a patch removing `/steps/N/gate` or
  // swapping `/steps/N/gate/item` to an already-attempted Item would let advanceStep cross a
  // gate with no attempt. Any op whose `path` (or `from`, for move/copy) is outside `/root`
  // Refuses, naming the rejected path.
  patch(session: string, handle: string, patch: ScenePatch): Result<MountState> {
    const mount = this.bySession.get(session)?.get(handle);
    if (!mount) {
      return refuse("patch", `no mount ${handle} in session ${session}`);
    }
    if (mount.kind !== "scene" || !mount.scene) {
      return refuse("patch", `mount ${handle} is a ${mount.kind}, not a patchable Scene`);
    }
    for (const op of patch) {
      const outside = !underRoot(op.path) || ("from" in op && !underRoot(op.from));
      if (outside) {
        return refuse(
          "patch",
          `patch op targets ${"from" in op ? `${op.from} -> ${op.path}` : op.path}, outside the renderable tree; patches may only edit /root, never the authored step program (/steps)`,
        );
      }
    }
    const applied = applyScenePatch(mount.scene, patch);
    if (!applied.ok) {
      return refuse("patch", applied.error);
    }
    mount.scene = applied.value;
    // Keep the re-mountable artifact in step with the live tree so a warm resume after a patch
    // restores the *current* Scene, not the one first mounted (ADR-0013).
    mount.artifact = { kind: "scene", scene: applied.value };
    mount.sceneVersion += 1;
    return ok(stateOf(mount));
  }

  // Advance (or rewind) a mounted Scene walkthrough to step `to`, gate-enforced. The daemon is
  // authoritative over step position (ADR-0005 extended to Scenes): the renderer asks here, the
  // Canvas does not move a gate off-protocol. Mechanics:
  //   - a non-existent mount, a non-Scene mount, or an out-of-range target each Refuse (never a
  //     silent no-op): valid targets are -1 (base) .. steps.length-1.
  //   - moving backward (or staying put) is always permitted — a gate only guards forward travel.
  //   - moving forward checks EVERY gate strictly between the current step and the target: a
  //     gate at step g is crossed when advancing from <= g to > g. A multi-step forward jump
  //     therefore cannot skip an unattempted gate (no skip-over hole). The FIRST unattempted
  //     gate's Refusal is returned (the learner is steered to it), and the step does not move.
  // The gate-attempt check is the Registrar's (mayAdvanceGate) — passed in as a closure so the
  // Canvas stays pure mount/state mechanics and the pedagogy rule lives in one place.
  advanceStep(
    session: string,
    handle: string,
    to: number,
    gateCheck: (item: string) => Result<true>,
  ): Result<MountState> {
    const mount = this.bySession.get(session)?.get(handle);
    if (!mount) {
      return refuse("advanceStep", `no mount ${handle} in session ${session}`);
    }
    if (mount.kind !== "scene" || !mount.scene) {
      return refuse("advanceStep", `mount ${handle} is a ${mount.kind}, not a steppable Scene`);
    }
    const steps = mount.scene.steps ?? [];
    if (to < -1 || to >= steps.length) {
      return refuse(
        "advanceStep",
        `step ${to} out of range for ${handle} (-1..${steps.length - 1})`,
      );
    }
    // Forward only: a gate at index g is crossed when from <= g < to. Check each in order so the
    // first unattempted gate is the one the learner is steered to (no skip-over of an intervening
    // gate on a multi-step jump).
    for (let g = mount.step; g < to; g++) {
      const gate = steps[g]?.gate;
      if (!gate) continue;
      const allowed = gateCheck(gate.item);
      if (!allowed.ok) return allowed;
    }
    mount.step = to;
    return ok(stateOf(mount));
  }

  // Unmount: drop the mount. Unmounting an unknown handle Refuses (the caller's model of the
  // Canvas is wrong — steer it, don't pretend success). After unmount a later patch against
  // the same handle Refuses as a nonexistent mount, which the lifecycle test pins.
  unmount(session: string, handle: string): Result<{ unmounted: string }> {
    const table = this.bySession.get(session);
    if (!table?.has(handle)) {
      return refuse("unmount", `no mount ${handle} in session ${session}`);
    }
    table.delete(handle);
    return ok({ unmounted: handle });
  }

  // The semantic echo (doc 6 §2 decision 3): the mounted artifact tree + state as data, never
  // char cells (cell detail is v0.3). Empty session => an empty mount list, not a Refusal.
  snapshot(session: string): Result<CanvasSnapshot> {
    const table = this.bySession.get(session);
    const mounts = table ? [...table.values()].map(stateOf) : [];
    return ok({ version: CANVAS_VERSION, session, mounts });
  }
}

// A JSON-Patch path is within the renderable tree when it is `/root` itself or a descendant
// (`/root/...`). The trailing-slash check keeps a sibling like `/rootother` from sneaking past.
function underRoot(path: string): boolean {
  return path === "/root" || path.startsWith("/root/");
}

function stateOf(mount: Mount): MountState {
  return {
    handle: mount.handle,
    kind: mount.kind,
    placement: mount.placement,
    artifact: mount.artifact,
    ...(mount.kind === "scene" ? { sceneVersion: mount.sceneVersion, step: mount.step } : {}),
  };
}

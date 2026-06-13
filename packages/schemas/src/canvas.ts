import { z } from "zod";
import { Placement } from "./common";
import { Scene } from "./scene";

// Canvas mount vocabulary (doc 6 §2, ADR-0007). The Canvas is the single door for putting
// anything on screen: one `mount` over the tagged Artifact union, then `patch`/`unmount`/
// `snapshot`. The daemon owns the policy and state (which artifacts are mounted, where, in
// what version); the renderer executes the render. The taint check runs at Dispatch before
// any mount — in v0.1 only Prefabs and Scenes exist so it always passes, but the door must
// know about the third kind so v0.3 turns a key instead of retrofitting a policy.

export const CANVAS_VERSION = 1;

// The mountable Artifact union (CONTEXT: Artifact). A Prefab invocation (name + props) or a
// Scene spec render today; a Generated Component is schema-complete but its mount is gated by
// the trust ladder (tainted sessions run no unreviewed code, ADR-0019). v0.1 ships no T3, so
// `generated_component` exists in the schema purely so the Dispatch taint check has a real
// kind to refuse — appended to the union, never overloading the two real kinds.
export const MountArtifact = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("prefab"),
    name: z.string(),
    props: z.record(z.string(), z.unknown()),
  }),
  z.object({ kind: z.literal("scene"), scene: Scene }),
  z.object({
    kind: z.literal("generated_component"),
    // Identity only; the source/manifest review path is v0.3. Present so the trust check has
    // something to name when it refuses in a tainted session.
    name: z.string(),
    version: z.string(),
  }),
]);
export type MountArtifact = z.infer<typeof MountArtifact>;

export const ArtifactKind = z.enum(["prefab", "scene", "generated_component"]);
export type ArtifactKind = z.infer<typeof ArtifactKind>;

// One mounted artifact's semantic state — the snapshot's per-mount echo. Artifact state as
// data (doc 6 §2 decision 3): the mounted kind, its placement, and for a Scene its current
// version (bumped on each applied patch). Char-cell detail is v0.3.
export const MountState = z.object({
  handle: z.string(),
  kind: ArtifactKind,
  placement: Placement,
  // Scene-only: the running patch revision, so `snapshot` can say "scene v3".
  sceneVersion: z.number().int().nonnegative().optional(),
  // Scene-only: the step the walkthrough is currently folded to (-1 = before any step, the
  // base state; plans/09's base-state convention). Persisted so a warm resume restores the
  // mid-walkthrough position, not just the artifact (v0.2 gate steps). Authoritative state —
  // moved only through the `advanceStep` route, never from a renderer event, so a gate is
  // never crossed off-protocol. Optional so the snapshot stays additive over the v0.1 shape.
  step: z.number().int().min(-1).optional(),
  // The full re-mountable artifact the Canvas was handed (a Prefab's name+props, or a Scene's
  // live patched tree). Carried so a warm resume can re-mount each artifact exactly as it was
  // (ADR-0013) — the renderer rebuilds the Canvas from this, no model needed. Optional so the
  // snapshot stays additive over the pre-restore shape.
  artifact: MountArtifact.optional(),
});
export type MountState = z.infer<typeof MountState>;

// The semantic echo `snapshot` returns by default (doc 6 §2): the mounted artifact tree +
// state as data, hundreds of tokens, so the agent glancing at the Canvas is near-free.
// `detail: "cells"` (the captureCharFrame grid) is reserved for v0.3.
export const CanvasSnapshot = z.object({
  version: z.literal(CANVAS_VERSION),
  session: z.string(),
  mounts: z.array(MountState),
});
export type CanvasSnapshot = z.infer<typeof CanvasSnapshot>;

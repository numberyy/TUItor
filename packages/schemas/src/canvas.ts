import { z } from "zod";
import { Placement } from "./common";
import { Manifest } from "./manifest";
import { Scene } from "./scene";

// Canvas mount vocabulary (doc 6 §2, ADR-0007). The Canvas is the single door for putting
// anything on screen: one `mount` over the tagged Artifact union, then `patch`/`unmount`/
// `snapshot`. The daemon owns the policy and state (which artifacts are mounted, where, in
// what version); the renderer executes the render. The restriction check runs at Dispatch before
// any mount — in v0.1 only Prefabs and Scenes exist so it always passes, but the door must
// know about the third kind so v0.3 turns a key instead of retrofitting a policy.

export const CANVAS_VERSION = 1;

// The mountable Artifact union (CONTEXT: Artifact). A Prefab invocation (name + props) or a
// Scene spec render today; a Generated Component is schema-complete but its mount is gated by
// the trust ladder (Restricted sessions run no unreviewed code, ADR-0019). v0.1 ships no T3, so
// `generated_component` exists in the schema purely so the Dispatch restriction check has a real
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
    // Identity the trust check names when it refuses in a Restricted session.
    name: z.string(),
    version: z.string(),
    // The component's module text — what PluginHost dynamic-imports after the daemon clears the
    // mount (v0.3 prereqs §2). Carried on the artifact so the same value the static accident scan
    // and the bless-time source-diff review saw is the one that mounts; the manifest below is data
    // parsed without executing it (ADR-0007). Optional so the schema stays additive over the v0.1
    // identity-only shape.
    source: z.string().optional(),
    // The component's manifest (plans/09) — the Floor's source text, declared events, props
    // schema, and capability requests the rung gate reads, all parseable without running `source`.
    manifest: Manifest.optional(),
    // Instance props, handed frozen to the component factory as host.props (additive, adversarial-
    // review finding: the generateComponent description teaches components to read host.props, but
    // without this field no props could ever reach a live component — every mount rendered {}).
    // This is also what makes a LIBRARY component reusable: the same stored source mounts with new
    // data. Shape-checking against the manifest's propsSchema stays the component's own concern (a
    // throw on bad props lands on the Floor via the PluginHost supervisor, never a crash).
    props: z.record(z.string(), z.unknown()).optional(),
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

// How much detail `snapshot` returns (v0.3 prereqs §3/§7). The default `semantic` echo is the
// cheap mounted-artifact tree; `cells` additionally asks for the live char-cell grid, which costs
// a daemon→renderer round-trip (the new `requestCells` renderer-caller route) because the live
// CliRenderer has no frame-capture the way the test renderer's captureCharFrame does. The param is
// optional on the request; absent means `semantic`, so the snapshot stays additive.
export const SnapshotDetail = z.enum(["semantic", "cells"]);
export type SnapshotDetail = z.infer<typeof SnapshotDetail>;

export const SnapshotParams = z.object({
  detail: SnapshotDetail.optional(),
});
export type SnapshotParams = z.infer<typeof SnapshotParams>;

// One char cell of the serialized live grid: the glyph and its colors as strings (the renderer's
// own color representation, carried as data). The grid round-trips as plain JSON, no renderer types.
export const Cell = z.object({
  char: z.string(),
  fg: z.string(),
  bg: z.string(),
});
export type Cell = z.infer<typeof Cell>;

// The serialized live cell grid `detail: "cells"` returns — row-major, each row an array of cells.
export const CellsDetail = z.object({
  rows: z.array(z.array(Cell)),
});
export type CellsDetail = z.infer<typeof CellsDetail>;

// requestCells params (v0.3 prereqs §3/§7): the renderer-caller route that carries the live cell
// grid INTO the daemon. The live CliRenderer has no daemon-side frame buffer (the daemon never sits
// in the render loop — architecture invariant), so the round-trip is inverted: the renderer, which
// owns the geometry, serializes its `currentRenderBuffer` (chars + per-cell fg/bg, the same grid the
// test renderer's captureCharFrame reads) and pushes it here; the daemon stores it as the session's
// latest cells, and `snapshot(detail: "cells")` serves it back. The cells originate from a renderer
// round-trip into the daemon's store — the honest hand-rolled live-buffer serialization the roadmap
// names, not a fictitious daemon-side capture.
export const RequestCellsParams = z.object({
  cells: CellsDetail,
});
export type RequestCellsParams = z.infer<typeof RequestCellsParams>;

// The semantic echo `snapshot` returns by default (doc 6 §2): the mounted artifact tree +
// state as data, hundreds of tokens, so the agent glancing at the Canvas is near-free.
// `detail: "cells"` adds `cellsDetail` — the captureCharFrame-style live grid (v0.3 §3); absent
// on a `semantic` snapshot, so the response stays additive over the v0.1 shape.
export const CanvasSnapshot = z.object({
  version: z.literal(CANVAS_VERSION),
  session: z.string(),
  mounts: z.array(MountState),
  cellsDetail: CellsDetail.optional(),
});
export type CanvasSnapshot = z.infer<typeof CanvasSnapshot>;

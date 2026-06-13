import { z } from "zod";
import { CellsDetail } from "./canvas";
import { Manifest } from "./manifest";

// Component library shapes (v0.3 prereqs §1/§5/§6, ADR-0014/0019). The four-rung trust ladder is a
// stored state machine in the library DB; these types cross the Dispatch seam because the agent's
// `search_components`/`get_component` return component data from the daemon. The library DB owns the
// usage/crash counters (plans/09) — they are NOT in this Component shape, which mirrors the stored
// per-component row the seam carries.

export const LIBRARY_VERSION = 1;

// The trust ladder (ADR-0014: promotion is always a human act). quarantined → approved → blessed →
// installed, in increasing trust. quarantined is fresh T3; approved is the renderer review-to-unlock
// (session-scoped); blessed is the load-bearing human review at `tuitor bless` (mounts in a tainted
// session, only props supplied, ADR-0019); installed is OUT until v1.0 but named so the state
// machine is closed and the schema does not need a version bump to gain it.
export const Rung = z.enum(["quarantined", "approved", "blessed", "installed"]);
export type Rung = z.infer<typeof Rung>;

// One library component row (v0.3 prereqs §5 migration-6 `components` table). `id` is `name@version`.
// `snapshot` is the cells thumbnail captured at bless (§1) — optional because a quarantined
// component has not been through admission yet. `birthSession`/`tainted` carry provenance the taint
// gate reads (ADR-0020); `blessedMs` is the injected clock stamp set at the bless ceremony, absent
// below the blessed rung. The usage/crash counters live in `component_stats`, not here.
export const Component = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  rung: Rung,
  source: z.string(),
  manifest: Manifest,
  snapshot: CellsDetail.optional(),
  birthSession: z.string(),
  tainted: z.boolean(),
  blessedMs: z.number().int().nonnegative().optional(),
});
export type Component = z.infer<typeof Component>;

// One row of the library overview the reuse metric surfaces (M4; v0.3 prereqs §5). The stored rung +
// counters + bless stamp per component; the CLI computes the reuse ratio (usageCount over sessions-
// since-bless) from these. No source/manifest — this is the dashboard view, not the reuse payload.
export const ComponentStat = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  rung: Rung,
  usageCount: z.number().int().nonnegative(),
  crashCount: z.number().int().nonnegative(),
  blessedMs: z.number().int().nonnegative().optional(),
});
export type ComponentStat = z.infer<typeof ComponentStat>;

export const LibraryOverview = z.object({
  components: z.array(ComponentStat),
});
export type LibraryOverview = z.infer<typeof LibraryOverview>;

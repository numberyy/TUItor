import { z } from "zod";

// Deprecation metadata (roadmap 06 surface freeze; docs/STABILITY.md). The freeze turns
// additive-evolution into a published guarantee, so a field/variant is never silently removed: it is
// first MARKED deprecated, then removed only after the stated cycle. This marker is the schema the
// stability policy references — attached to a deprecated field, variant, or Dispatch method's
// metadata so tooling (and the changelog contract) can read the deprecation uniformly.
//
// Additive like everything else: a `Deprecated` marker appearing on a previously-stable surface does
// NOT change that surface's shape — it is metadata about it. `since` is the version the deprecation
// was announced; `removeAfter` is the version after which removal is permitted (one deprecation cycle
// must elapse, STABILITY.md). `replacement` names the additive successor (the new variant/field a
// caller migrates to), and `reason` is the one-line human note shown in the changelog.

export const Deprecated = z
  .object({
    deprecated: z.literal(true),
    since: z.string().min(1),
    removeAfter: z.string().min(1),
    replacement: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
  })
  .strict();
export type Deprecated = z.infer<typeof Deprecated>;

// The stability tier a public surface declares (docs/STABILITY.md). `experimental` may change
// without a deprecation cycle; `stable` is frozen under the additive-evolution guarantee (the
// deprecation cycle is mandatory before removal); `deprecated` carries a `Deprecated` marker and is
// scheduled for removal. MCP surfaces graduate experimental → stable at v1.0 (roadmap 06).
export const StabilityTier = z.enum(["experimental", "stable", "deprecated"]);
export type StabilityTier = z.infer<typeof StabilityTier>;

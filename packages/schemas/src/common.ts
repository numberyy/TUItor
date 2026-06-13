import { z } from "zod";

export const Placement = z.enum(["flow", "pinned", "overlay", "focus"]);
export type Placement = z.infer<typeof Placement>;

// Birth-session taint mark carried by text-bearing records (ADR-0020). Numbers are
// clean; only text-bearing records carry provenance, and loading a tainted-origin
// record taints the reading session.
export const Provenance = z.object({
  sessionId: z.string(),
  episodeId: z.string().optional(),
  tainted: z.boolean(),
});
export type Provenance = z.infer<typeof Provenance>;

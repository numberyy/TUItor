import { z } from "zod";

// Digest v1 (doc 6 §4): the structured wake bundle that rouses the agent. Composed by
// EventDigest from the raw event stream plus Registrar records; never prose — the
// ContextAssembler renders it. The agent sleeps between Digests; mechanical
// interactions never wake it.

export const DIGEST_VERSION = 1;

// Why the agent was woken (static wake-policy table, doc 6 §4). No struggle derivation
// in v0.1 (v0.2).
export const WakeReason = z.enum(["learner_message", "mechanical_burst", "idle"]);
export type WakeReason = z.infer<typeof WakeReason>;

// Append-only mastery delta (doc 6 §6): "closures 0.4→0.6". Read-side aggregation; it
// never feeds back into FSRS state (plans/11 §2).
export const MasteryDelta = z.object({
  concept: z.string(),
  from: z.number(),
  to: z.number(),
});
export type MasteryDelta = z.infer<typeof MasteryDelta>;

export const Digest = z.object({
  version: z.literal(DIGEST_VERSION),
  session: z.string(),
  reason: WakeReason,
  // Plain-English summaries of what happened while dormant (e.g. "quiz answered 7/10").
  summaries: z.array(z.string()),
  masteryDeltas: z.array(MasteryDelta),
  idleMs: z.number().int().nonnegative().optional(),
});
export type Digest = z.infer<typeof Digest>;

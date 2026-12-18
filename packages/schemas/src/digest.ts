import { z } from "zod";

// Digest v1 (doc 6 §4): the structured wake bundle that rouses the agent. Composed by
// EventDigest from the raw event stream plus Registrar records; never prose. The agent sleeps
// between Digests; mechanical interactions never wake it.

export const DIGEST_VERSION = 1;

// How the static wake-policy table treats an event kind (doc 6 §4): `immediate` wakes the agent now,
// `coalesce` buffers it into the current mechanical-burst window.
export const WakeBehavior = z.enum(["immediate", "coalesce"]);
export type WakeBehavior = z.infer<typeof WakeBehavior>;

// Why the agent was woken (static wake-policy table, doc 6 §4). No struggle derivation
// in v0.1 (v0.2). `component_crash` is the v0.3 immediate wake carrying a floored Generated
// Component's traceback so the agent can repair or ladder to T2 (M5).
export const WakeReason = z.enum(["learner_message", "mechanical_burst", "component_crash"]);
export type WakeReason = z.infer<typeof WakeReason>;

// Append-only mastery delta (doc 6 §6): "closures 0.4→0.6". Read-side aggregation; it
// never feeds back into FSRS state (plans/11 §2).
export const MasteryDelta = z.object({
  concept: z.string(),
  from: z.number(),
  to: z.number(),
});
export type MasteryDelta = z.infer<typeof MasteryDelta>;

// Struggle picture (v0.2; doc 6 §4: "the wake-up Digest composes both into one struggle
// picture"). One composed view, not a module — struggle splits by data shape: EventDigest
// derives the stream-shaped fields (pause/burst — gone unless captured live), the
// Registrar derives the record-shaped fields (wrong-streaks/hint-depth/immediate-reveal —
// queryable forever). Both compose here. Strictly observational: struggle NEVER touches FSRS
// state or parameters (doc 8 honesty header) — it is curriculum-shaping context the agent
// reads, not a grade. Every field is optional so a Digest woken before any struggle evidence
// carries an empty picture (or omits it), never a fabricated zero.
export const StrugglePicture = z.object({
  // --- Stream-shaped (EventDigest, under the injected clock) ---
  // The recent rapid-resubmit burst: how many wrong answers landed back-to-back inside the
  // coalescing window on the same Item (frantic retrying reads as struggle). Absent when no burst.
  recentBurst: z
    .object({ item: z.string(), wrongResubmits: z.number().int().nonnegative() })
    .optional(),
  // Minimal pause structure within the current activity: the count of inter-event gaps and the
  // longest one (long deliberation between steps reads differently than a fast clip). Just two
  // named measures, not a histogram — honest and small.
  pauseProfile: z
    .object({
      gaps: z.number().int().nonnegative(),
      longestGapMs: z.number().int().nonnegative(),
    })
    .optional(),
  // --- Record-shaped (Registrar, queried from existing tables) ---
  // Per recent Item: the current run of consecutive wrong attempts (newest attempts first). A
  // standing wrong-streak is the clearest record-shaped struggle. Empty when nothing is failing.
  wrongStreaks: z
    .array(z.object({ item: z.string(), streak: z.number().int().positive() }))
    .optional(),
  // How deep the learner has gone into the hint ladder across recent Items: the max level
  // delivered, per Item with any hint taken. Empty when no hints were taken.
  hintDepth: z
    .array(z.object({ item: z.string(), maxLevel: z.number().int().min(1).max(3) }))
    .optional(),
  // The immediate-reveal rate: learner-initiated reveals over attempts across recent Items
  // (the offloading metric, doc 8). 0 with no reveals; absent when there is no attempt history
  // to take a rate over (a rate of 0/0 is not 0 — it is undefined, so omit it).
  immediateRevealRate: z.number().min(0).max(1).optional(),
});
export type StrugglePicture = z.infer<typeof StrugglePicture>;

// Session posture (G1): the learner's intent for this sitting, stored on the Session at open.
// `answer` is `tuitor ask`: a plain question-and-answer chat, nothing recorded. `teach` is
// `tuitor learn`: the Socratic loop. A session opened without one is `teach`.
export const SessionPosture = z.enum(["answer", "teach"]);
export type SessionPosture = z.infer<typeof SessionPosture>;

export const Digest = z.object({
  version: z.literal(DIGEST_VERSION),
  session: z.string(),
  reason: WakeReason,
  // Plain-English summaries of what happened while dormant (e.g. "quiz answered 7/10").
  summaries: z.array(z.string()),
  masteryDeltas: z.array(MasteryDelta),
  // The composed struggle picture (v0.2, additive). One picture per Digest, stream + record
  // shaped. Absent on a Digest with no struggle evidence — never a fabricated empty object.
  struggle: StrugglePicture.optional(),
});
export type Digest = z.infer<typeof Digest>;

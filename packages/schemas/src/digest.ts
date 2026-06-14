import { z } from "zod";
import { EventKind } from "./event";

// Digest v1 (doc 6 §4): the structured wake bundle that rouses the agent. Composed by
// EventDigest from the raw event stream plus Registrar records; never prose — the
// ContextAssembler renders it. The agent sleeps between Digests; mechanical
// interactions never wake it.

export const DIGEST_VERSION = 1;

// Per-session wake-policy override (v0.2; prerequisites §2, doc 6 §4 decision 1). The static
// wake-policy table was shaped for this: a session may layer overrides on top — "hover vs
// withdraw", the struggle-response lever. An override never edits the table; the effective
// behavior is the static table with the session's overrides applied. `suppress` is new behavior
// (drop the wake, still record the event). `coalesceMs` overrides the coalescing-window length
// for that kind only when given. Session-scoped, journaled (it rides a Dispatch call), cleared
// at session end.
export const WakeOverrideBehavior = z.enum(["immediate", "coalesce", "suppress"]);
export type WakeOverrideBehavior = z.infer<typeof WakeOverrideBehavior>;

export const WakeOverride = z.object({
  wake: WakeOverrideBehavior,
  coalesceMs: z.number().int().positive().optional(),
});
export type WakeOverride = z.infer<typeof WakeOverride>;

// The override map: a PARTIAL map over the existing EventKind union. An unknown kind fails the
// parse (Refusal at Dispatch) — overrides reference the same closed vocabulary the static table
// is keyed by, never a free-form class. A typo'd kind is a refusal, not a silent no-op override.
export const SetWakePolicyParams = z.object({
  // z.partialRecord: a PARTIAL map over the closed EventKind union — an empty map is valid
  // (clearing), a subset is valid (override just some kinds), and an unknown key fails the parse
  // (Refusal at Dispatch). A plain z.record over an enum would force every kind to be present.
  overrides: z.partialRecord(EventKind, WakeOverride),
  reason: z.string().optional(),
});
export type SetWakePolicyParams = z.infer<typeof SetWakePolicyParams>;

// Why the agent was woken (static wake-policy table, doc 6 §4). No struggle derivation
// in v0.1 (v0.2). `component_crash` is the v0.3 immediate wake carrying a floored Generated
// Component's traceback so the agent can repair or ladder to T2 (M5).
export const WakeReason = z.enum([
  "learner_message",
  "mechanical_burst",
  "idle",
  "component_crash",
]);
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
// derives the stream-shaped fields (idle/pause/burst — gone unless captured live), the
// Registrar derives the record-shaped fields (wrong-streaks/hint-depth/immediate-reveal —
// queryable forever). Both compose here. Strictly observational: struggle NEVER touches FSRS
// state or parameters (doc 8 honesty header) — it is curriculum-shaping context the agent
// reads, not a grade. Every field is optional so a Digest woken before any struggle evidence
// carries an empty picture (or omits it), never a fabricated zero.
export const StrugglePicture = z.object({
  // --- Stream-shaped (EventDigest, under the injected clock) ---
  // Milliseconds of unbroken silence at the moment this picture was composed (the idle stretch
  // the wake noticed). Absent when the learner is active.
  idleMs: z.number().int().nonnegative().optional(),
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

// Session posture (G1): the learner's INTENT for this sitting, set once at session open and carried
// on the opening Digest so the agent reads intent instead of guessing it from the request prose.
// `answer` is the quick-lookup posture (`tuitor ask`): a concise answer + at most one inline visual +
// an offer to teach it properly — NO syllabus/curriculum spun up. `teach` is the full adaptive
// curriculum (`tuitor learn`). Posture is the posture of the OPENING turn, NEVER a cap on depth: an
// answer-posture session that the learner then says "teach me" to runs the full curriculum from there
// (depth stays a posture, never a cap). Absent ⇒ "teach": existing journals and any non-opening Digest
// parse unchanged and read as the teaching default (append-only, byte-identical-prefix safe).
export const SessionPosture = z.enum(["answer", "teach"]);
export type SessionPosture = z.infer<typeof SessionPosture>;

export const Digest = z.object({
  version: z.literal(DIGEST_VERSION),
  session: z.string(),
  reason: WakeReason,
  // The session's posture (G1, additive). Present on the OPENING Digest (the daemon sets it from the
  // verb the CLI opened with — `ask`→"answer", `learn`→"teach"); absent on later wakes, which inherit
  // the posture the agent already read. Absent ⇒ teach (the safe default; never a cap on depth).
  posture: SessionPosture.optional(),
  // Plain-English summaries of what happened while dormant (e.g. "quiz answered 7/10").
  summaries: z.array(z.string()),
  masteryDeltas: z.array(MasteryDelta),
  idleMs: z.number().int().nonnegative().optional(),
  // The composed struggle picture (v0.2, additive). One picture per Digest, stream + record
  // shaped. Absent on a Digest with no struggle evidence — never a fabricated empty object.
  struggle: StrugglePicture.optional(),
});
export type Digest = z.infer<typeof Digest>;

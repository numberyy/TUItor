import { z } from "zod";
import { MountArtifact } from "./canvas";
import { Placement } from "./common";

// Resume schemas v1 (ADR-0013; doc 7 §1): what `resumeTrack` answers the CLI with when the
// learner comes back to a Track. Resume re-enters a Track, not a chat — the conversation is
// disposable, the Registrar's records persist. Two modes, decided by the daemon against the
// injected clock and a configurable warm window (default ~4h):
//
//   warm — within the window: restore the exact sitting. The same open Session is re-attached
//          and the renderer rebuilds the Canvas from the daemon's mount snapshot (a half-
//          answered quiz re-mounts as it was). An interruption is not an event.
//   cold — past the window (or a closed/never-seen Track): a fresh Session seeded from memory,
//          opening with a ~30-second recap quiz composed from due + recent Items (retrieval
//          practice, not re-reading — the science the whole product rests on). Old context is
//          never replayed.
//
// `learnTrack` answers the create-or-reopen + Syllabus-ratify entry the `tuitor learn` command
// rides. Versioned like every other schema; an unknown mode fails parse and Dispatch Refuses.

export const RESUME_VERSION = 1;

// One mount to restore on a warm resume: the handle, placement, and the full re-mountable
// artifact the renderer re-mounts, in the order the Canvas held them. The artifact is the exact
// MountArtifact the Canvas was handed — a Prefab's name+props, or a Scene's live patched tree —
// so a warm restore needs no model: the daemon's own mount snapshot is sufficient (ADR-0013).
// Optional because an empty snapshot restores nothing; the in-progress per-Prefab answer state
// (a half-typed selection) is local UI state the daemon was never told, so it rides the renderer
// re-mount client-side, not this field (v0.1 has no partial-answer Signal).
export const RestoreMount = z.object({
  handle: z.string(),
  placement: Placement,
  artifactRef: MountArtifact.optional(),
  // Scene-only: the step the walkthrough was folded to when the learner walked away, so a warm
  // resume re-mounts the Scene AND restores its mid-walkthrough position (v0.2 gate steps).
  // Absent for a Prefab or a stepless/at-base Scene; the renderer folds to it on re-mount.
  step: z.number().int().min(-1).optional(),
});
export type RestoreMount = z.infer<typeof RestoreMount>;

export const ResumePlan = z.discriminatedUnion("mode", [
  z.object({
    version: z.literal(RESUME_VERSION),
    mode: z.literal("warm"),
    track: z.string(),
    session: z.string(),
    // How long the Session had been idle when resumed — what made it warm (<= the window).
    idleMs: z.number().int().nonnegative(),
    // The Canvas mounts to rebuild, in order. Empty when nothing was on screen.
    restore: z.array(RestoreMount),
  }),
  z.object({
    version: z.literal(RESUME_VERSION),
    mode: z.literal("cold"),
    track: z.string(),
    // The fresh Session id the daemon opened for this sitting.
    session: z.string(),
    // The recap-quiz Items, composed from due + recent (retrieval, not re-reading). May be
    // shorter than the daemon wanted (fewer eligible Items exist) or empty (none exist yet).
    recapItems: z.array(z.string()),
    // Why it was cold: the window lapsed, the prior Session was closed, or no prior Session
    // ever existed. Surfaced so the CLI can say "welcome back" vs "let's begin".
    reason: z.enum(["window_lapsed", "session_closed", "no_prior_session"]),
  }),
]);
export type ResumePlan = z.infer<typeof ResumePlan>;

// The default warm window (ADR-0013: "within ~4 hours"). Config-overridable via
// TUITOR_WARM_WINDOW_MS so a deployment can widen or tighten it without a code change. The
// boundary is inclusive-warm: an idle of exactly the window is still warm (pinned by a test).
export const DEFAULT_WARM_WINDOW_MS = 4 * 60 * 60 * 1000;

// How many Items the cold-resume recap quiz wants (a ~30-second retrieval bookend). Composed
// due-first, then recent to fill; fewer eligible Items yields a shorter recap, never padding.
export const RECAP_WANT = 5;

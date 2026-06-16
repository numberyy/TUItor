import { z } from "zod";
import { TrackHandle } from "./track";

// Syllabus request schemas (audit P0-3; pre-v1 audit §2b/§5 P0-3; plans/11 §1). The Syllabus is the
// learner's consent point — the planned lesson arc the agent commits to and adapts (worked example →
// faded completion → independent retrieval), executing exactly ONE step per turn. The daemon already
// owns the Syllabus (Registrar.proposeSyllabus/ratifySyllabus/progressSyllabus + the proposeSyllabus/
// ratifySyllabus/progressSyllabus routes), but those routes declared their params INLINE in dispatch.ts,
// so the agent tool layer had no shared schema to bind to. These are the same route param shapes lifted
// into the schema package so the daemon route and the new agent tool reference ONE source and cannot
// drift — the exact posture SetWakePolicyParams already takes. No new daemon types: this reuses the
// existing route shapes verbatim, tightening only `status` to the status vocabulary the SyllabusProgressed
// signal already names. Versioned/additive like every Dispatch shape.

// The per-Concept progress status (matches the SyllabusProgressed signal's vocabulary and the
// syllabus_entries.status column). "Where you are in a Track is the first entry that isn't done."
export const SyllabusStatus = z.enum(["untouched", "in_progress", "done"]);
export type SyllabusStatus = z.infer<typeof SyllabusStatus>;

// proposeSyllabus: the agent proposes the plan (an ordered list of Concept ids for the Track). A
// re-propose is a revision — the Registrar upserts per Concept so prior consent/progress survive and only
// the order moves. `session` is the birth-session the entry carries for taint provenance (ADR-0020).
// `track` is the stable TrackHandle (bug H2): the opaque id placeTrack minted and the agent threads back,
// never a re-invented prose string — that is what killed the 15 proposeSyllabus FK errors and the
// ML→Math subject drift. At the wire it is a non-empty string; the brand is the compile-time tag.
export const ProposeSyllabusParams = z.object({
  track: TrackHandle,
  concepts: z.array(z.string()),
  session: z.string(),
});
export type ProposeSyllabusParams = z.infer<typeof ProposeSyllabusParams>;

// ratifySyllabus: the learner's consent — approve membership + order. Only ratified entries count as the
// plan. `approved` is the Concept ids the learner kept, in the order they kept them. `track` is the stable
// TrackHandle (H2).
export const RatifySyllabusParams = z.object({
  track: TrackHandle,
  approved: z.array(z.string()),
});
export type RatifySyllabusParams = z.infer<typeof RatifySyllabusParams>;

// progressSyllabus: mark one Concept's position in the arc as the learner moves through it. `track` is
// the stable TrackHandle (H2).
export const ProgressSyllabusParams = z.object({
  track: TrackHandle,
  concept: z.string(),
  status: SyllabusStatus,
});
export type ProgressSyllabusParams = z.infer<typeof ProgressSyllabusParams>;

// --- Keep-teaching read (S2): the agent reads its own position so multi-lesson teaching survives
// a context fold and never re-bootstraps. The daemon already stores the arc (syllabus_entries); H1's
// tool-history carries WHAT the agent did, but not the AUTHORITATIVE current plan + cursor. This is
// that read: one ordered entry per ratified Concept with its status, plus the resolved cursor ("where
// you are is the first entry that isn't done"). It is also exactly the data the OverviewMap prefab's
// `plan` + `youAreHere` want, so the agent reads once and feeds both the plan and the map. The
// entries carry the Concept LABEL (text-bearing learner memory) so the route propagates restriction
// by Concept id, like every other label read (ADR-0027).

export const SyllabusStateParams = z.object({ track: TrackHandle });
export type SyllabusStateParams = z.infer<typeof SyllabusStateParams>;

// One row of the durable arc: the Concept, its label, its position, its progress, and whether the
// learner ratified it (only ratified entries are the committed plan). Ordered by position.
export const SyllabusStateEntry = z
  .object({
    concept: z.string(),
    label: z.string(),
    position: z.number().int().nonnegative(),
    status: SyllabusStatus,
    ratified: z.boolean(),
  })
  .strict();
export type SyllabusStateEntry = z.infer<typeof SyllabusStateEntry>;

// The whole arc + the resolved cursor. `current` is the first ratified entry that is not `done` (the
// CONTEXT rule "where you are is the first entry that isn't done"); null when the arc is empty or
// fully done (the curriculum is complete — the agent stops, or proposes more). `done`/`total` are the
// progress counts the persistent map and the "keep teaching" decision read.
export const SyllabusState = z
  .object({
    track: TrackHandle,
    entries: z.array(SyllabusStateEntry),
    current: z.string().nullable(),
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  })
  .strict();
export type SyllabusState = z.infer<typeof SyllabusState>;

// --- Interleaving (Phase 5a): the retrieval-transfer-ceiling fix — the agent reads the EARLIER
// ratified Concepts that are due for review right now, so it can weave a quick retrieval of earlier
// material into the current lesson (interleaving + spacing beats blocked practice). Pedagogy as a
// server-side READ, not a prompt claim: the candidates are derived from the ratified arc's cursor and
// live FSRS due state, so the agent cannot interleave a Concept that isn't actually due or earlier.
// `track` is the stable TrackHandle, or any value (it resolves to the session's Track), like the
// decay/scaffold reads. Concept ids + numbers only — no text — so the route carries no taint seam.

// `track` is OPTIONAL: omit it and it resolves to the session's Track (the decayForecast ergonomic),
// so the agent can read the interleave candidates mid-lesson without threading the handle.
export const InterleaveDueParams = z.object({ track: TrackHandle.optional() });
export type InterleaveDueParams = z.infer<typeof InterleaveDueParams>;

// One earlier Concept to interleave: its id, its `position` in the ratified arc (earlier = lower), and
// `due` = how many of its scheduled Items are FSRS-due now (most-due first is the strongest candidate).
export const ConceptInterleave = z
  .object({
    concept: z.string(),
    position: z.number().int().nonnegative(),
    due: z.number().int().nonnegative(),
  })
  .strict();
export type ConceptInterleave = z.infer<typeof ConceptInterleave>;

// --- Fade / scaffolding (S2): the scaffolding level is SERVER-SIDE state driven by the FSRS mastery
// estimate, not re-decided per prompt (expertise reversal — full worked example fades to faded steps
// to a bare problem as mastery rises). The agent READS this and authors at the named level, so the
// fade is a property of what the learner has actually mastered, not the model's mood. Three levels,
// monotone in mastery; the thresholds live in the daemon (one place), this is just the vocabulary.
export const ScaffoldLevel = z.enum(["full-worked", "faded", "bare"]);
export type ScaffoldLevel = z.infer<typeof ScaffoldLevel>;

export const ScaffoldParams = z.object({ concept: z.string() });
export type ScaffoldParams = z.infer<typeof ScaffoldParams>;

// The scaffold read: the named level + the mastery it was derived from (so the agent can cite the
// real number, not vibes — mirroring decayForecast's honesty). `mastery` is undefined for a never-
// seen Concept, which floors to full-worked (cold material always gets the worked example first).
export const ScaffoldState = z
  .object({
    concept: z.string(),
    level: ScaffoldLevel,
    mastery: z.number().min(0).max(1).optional(),
  })
  .strict();
export type ScaffoldState = z.infer<typeof ScaffoldState>;

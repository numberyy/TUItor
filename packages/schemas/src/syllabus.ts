import { z } from "zod";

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
export const ProposeSyllabusParams = z.object({
  track: z.string(),
  concepts: z.array(z.string()),
  session: z.string(),
});
export type ProposeSyllabusParams = z.infer<typeof ProposeSyllabusParams>;

// ratifySyllabus: the learner's consent — approve membership + order. Only ratified entries count as the
// plan. `approved` is the Concept ids the learner kept, in the order they kept them.
export const RatifySyllabusParams = z.object({
  track: z.string(),
  approved: z.array(z.string()),
});
export type RatifySyllabusParams = z.infer<typeof RatifySyllabusParams>;

// progressSyllabus: mark one Concept's position in the arc as the learner moves through it.
export const ProgressSyllabusParams = z.object({
  track: z.string(),
  concept: z.string(),
  status: SyllabusStatus,
});
export type ProgressSyllabusParams = z.infer<typeof ProgressSyllabusParams>;

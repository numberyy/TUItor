import { z } from "zod";
import { Provenance } from "./common";
import { FsrsGrade } from "./grade";
import { ArtifactRef, Item, JudgeRubric } from "./item";

// Review schemas v1 (doc 6 §8): the Conductor's I/O. Offline review is driven entirely
// through Dispatch with no agent attached — the Conductor picks due Items, mounts each
// Item's stored artifact, grades the offline-gradeable ones, queues the judged ones, and
// composes the exit ticket at session close. These shapes are what `startReview` / `next`
// / `submit` / `finish` return over the wire; versioned like every other schema.

export const REVIEW_VERSION = 1;

// What `startReview` reports back: the size of the interleaved due queue it built. An empty
// queue is a clean state, not a Refusal — review with zero due Items just has nothing to do.
export const ReviewStarted = z.object({
  version: z.literal(REVIEW_VERSION),
  session: z.string(),
  queued: z.number().int().nonnegative(),
});
export type ReviewStarted = z.infer<typeof ReviewStarted>;

// What `next()` returns: the Item the Conductor just mounted, with the handle the renderer
// addresses and the artifactRef the Canvas mounted. `done` when the queue is drained or the
// stop rule fired — the renderer then calls `finish`. A scene-ref Item whose Scene cannot be
// resolved offline (v0.1 stores no Scenes by id) degrades: it is skipped and the queue
// advances, never a crash (the degradation ladder lands on the next Item).
export const ReviewStep = z.union([
  z.object({
    version: z.literal(REVIEW_VERSION),
    done: z.literal(false),
    item: z.string(),
    handle: z.string(),
    prompt: z.string(),
    artifactRef: ArtifactRef,
    remaining: z.number().int().nonnegative(),
  }),
  z.object({
    version: z.literal(REVIEW_VERSION),
    done: z.literal(true),
  }),
]);
export type ReviewStep = z.infer<typeof ReviewStep>;

// The judge's defer-to-learner notes (v0.2; prerequisites §3): the judge's rationale + the
// misconception tags it attributed, shown beside the learner's two-button self-grade when the
// judge's confidence fell below the rubric floor. Text-bearing, so it carries the graded session's
// `provenance` — reading the notes out propagates taint (ADR-0020). The text is authored by the
// judge model, so it is data, not a security boundary; `provenance` is stamped at submit.
export const JudgeNotes = z.object({
  rationale: z.string(),
  misconceptions: z.array(z.string()),
  provenance: Provenance,
});
export type JudgeNotes = z.infer<typeof JudgeNotes>;

// One queued judge-deferred Item (doc 6 §8 decision 4): a judged-type Item answered offline
// cannot be graded without a model, so its raw response is queued, never dropped, and
// surfaced at the next agent-attached session for grade-on-reconnect. Persisted (survives a
// daemon restart), so the queue is durable state, not in-memory.
export const JudgeDeferred = z.object({
  version: z.literal(REVIEW_VERSION),
  // The queue-row id (v0.2, additive): the stable handle the judge grades by and the learner
  // self-grades by, so the same row is deleted exactly once.
  id: z.number().int().nonnegative(),
  item: z.string(),
  session: z.string(),
  response: z.string(),
  deferredMs: z.number().int().nonnegative(),
  // The judge's notes (v0.2, additive), present only on a row the judge graded below the
  // confidence floor and handed back to the learner. The renderer shows these beside the
  // two-button self-grade. Absent on a row not yet judged.
  notes: JudgeNotes.optional(),
});
export type JudgeDeferred = z.infer<typeof JudgeDeferred>;

// What `judgeNext` hands the judge client to grade (v0.2; prerequisites §3): one unit of judge
// work pulled from the queue. Carries everything the fixed-rubric judge needs and nothing the
// model should not see — the Item (for its rubric + concept context), the learner-facing `prompt`,
// the structured `rubric` the judge grades against, the learner's raw `response`, and the `session`
// the attempt belongs to (the verdict's birth session for taint, ADR-0020). A queue with no work
// returns null, never a Refusal — the judge polls and parks.
export const JudgeRequest = z.object({
  version: z.literal(REVIEW_VERSION),
  id: z.number().int().nonnegative(),
  item: Item,
  prompt: z.string(),
  rubric: JudgeRubric,
  response: z.string(),
  session: z.string(),
});
export type JudgeRequest = z.infer<typeof JudgeRequest>;

// The judge's verdict (v0.2; prerequisites §3, plans/08): wrong → Again, gaps → Hard, solid →
// Good. `misconceptions` are tag refs the judge attributes to the explanation; `confidence` is the
// judge's own certainty (below the rubric's `confidenceThreshold` the daemon does NOT grade — it
// defers to the learner self-grade with the rationale shown). `rationale` and the misconception
// tags are text-bearing — they carry the judge's authored text, born under the graded session's
// context, so they propagate taint on read-out (ADR-0020). The text is authored by the judge model,
// so it is data, not a security boundary; `provenance` is stamped at submit, not by the judge.
export const JudgeVerdict = z.object({
  verdict: z.enum(["wrong", "gaps", "solid"]),
  misconceptions: z.array(z.string()),
  confidence: z.number().min(0).max(1),
  rationale: z.string(),
});
export type JudgeVerdict = z.infer<typeof JudgeVerdict>;

// What `judgeSubmit` reports back (v0.2): whether the verdict graded (above the confidence floor)
// through the Registrar, or deferred to the learner self-grade with `notes`. On a confident grade
// the deferred row is deleted; on a defer the row is kept (annotated with the notes) for the learner
// to self-grade — so the same row is deleted exactly once, by whichever path resolves it.
export const JudgeSubmitResult = z.object({
  version: z.literal(REVIEW_VERSION),
  graded: z.boolean(),
  // The FSRS grade applied when `graded`; omitted on a defer (nothing was scheduled).
  grade: FsrsGrade.optional(),
  // Present only on a defer-to-learner: the judge's notes to show beside the self-grade.
  notes: JudgeNotes.optional(),
});
export type JudgeSubmitResult = z.infer<typeof JudgeSubmitResult>;

// The exit ticket (CONTEXT; doc 6 §8 decision 3): a short retrieval quiz at session close on
// what was just reviewed. Composed mechanically — Items the learner did well on this session
// first (reinforce the win), struggled Items as the fallback when nothing was newly solid. An
// abandoned session simply has no ticket; nothing downstream blocks on its absence.
// `source` says where the ticket's Items came from: a review session closes on what was reviewed
// (well first, struggled as fallback); a lesson session closes on what was newly ratified this
// sitting (the bookend to the cold-resume recap); `empty` when nothing was eligible. Additive —
// `ratified` was appended for the lesson-close path, never repurposing an existing value.
export const ExitTicket = z.object({
  version: z.literal(REVIEW_VERSION),
  session: z.string(),
  items: z.array(z.string()),
  source: z.enum(["reviewed_well", "struggled", "ratified", "empty"]),
});
export type ExitTicket = z.infer<typeof ExitTicket>;

import { z } from "zod";
import { ArtifactRef } from "./item";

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

// One queued judge-deferred Item (doc 6 §8 decision 4): a judged-type Item answered offline
// cannot be graded without a model, so its raw response is queued, never dropped, and
// surfaced at the next agent-attached session for grade-on-reconnect. Persisted (survives a
// daemon restart), so the queue is durable state, not in-memory.
export const JudgeDeferred = z.object({
  version: z.literal(REVIEW_VERSION),
  item: z.string(),
  session: z.string(),
  response: z.string(),
  deferredMs: z.number().int().nonnegative(),
});
export type JudgeDeferred = z.infer<typeof JudgeDeferred>;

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

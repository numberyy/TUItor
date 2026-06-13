import { z } from "zod";

// The raw event stream (CONTEXT: event vs Signal — "the harness emits events; the Registrar
// accepts Signals"). EventDigest consumes this stream and composes Digests from it plus
// Registrar records (doc 6 §4). An event is a UI happening with a timestamp from the injected
// clock; it may *produce* a Signal but is not one. v0.1 carries the few kinds the wake policy
// needs: a learner message (immediate wake), and the mechanical-burst kinds (quiz answers,
// hints, reveals) that coalesce. Unknown kind = parse failure; new kinds are appended to the
// union, never overloaded.

export const EVENT_VERSION = 1;

// A learner-authored message — the only event that wakes the agent immediately (doc 6 §4).
const LearnerMessage = z.object({
  kind: z.literal("learner_message"),
  atMs: z.number().int().nonnegative(),
  text: z.string(),
});

// Mechanical interactions that coalesce into a burst rather than waking the agent each time.
// They carry just enough to summarise: which item, and (for an answer) whether it landed.
const QuizAnswered = z.object({
  kind: z.literal("quiz_answered"),
  atMs: z.number().int().nonnegative(),
  item: z.string(),
  correct: z.boolean(),
});

const HintRequested = z.object({
  kind: z.literal("hint_requested"),
  atMs: z.number().int().nonnegative(),
  item: z.string(),
  level: z.number().int().min(1).max(3),
});

const AnswerRevealed = z.object({
  kind: z.literal("answer_revealed"),
  atMs: z.number().int().nonnegative(),
  item: z.string(),
});

// A Scene-walkthrough step transition (v0.2 gate steps). Renderer-local navigation that the
// agent learns its position from via Digests — it coalesces, never an immediate wake (a learner
// stepping through a walkthrough must not wake the tutor per step). The authoritative Canvas step
// state is moved only by the `advanceStep` route; this event is the wake-economy echo, never the
// state mutation (a renderer event must not be able to cross a gate — pedagogy lives in protocol).
const StepAdvanced = z.object({
  kind: z.literal("step_advanced"),
  atMs: z.number().int().nonnegative(),
  handle: z.string(),
  from: z.number().int().min(-1),
  to: z.number().int().min(-1),
});

export const Event = z.discriminatedUnion("kind", [
  LearnerMessage,
  QuizAnswered,
  HintRequested,
  AnswerRevealed,
  StepAdvanced,
]);
export type Event = z.infer<typeof Event>;

// The closed set of event kinds the wake policy table is keyed by (the policy itself lives in
// the daemon's EventDigest, data not schema). Exported so the policy's exhaustiveness can be
// asserted against the union.
export const EventKind = z.enum([
  "learner_message",
  "quiz_answered",
  "hint_requested",
  "answer_revealed",
  "step_advanced",
]);
export type EventKind = z.infer<typeof EventKind>;

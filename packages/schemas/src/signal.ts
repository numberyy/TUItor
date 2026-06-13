import { z } from "zod";
import { GradeReport } from "./grade";

// Signal catalog v0.1 (plans/10). The closed, versioned list of pedagogical facts the
// Registrar accepts. One discriminated union on `kind`; the version rides the envelope.
// Unknown kind = parse failure = Dispatch Refusal. Context is a field, never a new
// Signal: an attempt during review, behind a gate, or in an exit ticket is still
// `attempted` with a `context` tag.

export const SIGNAL_VERSION = 1;

export const AttemptContext = z.enum(["lesson", "review", "gate", "exit_ticket"]);
export type AttemptContext = z.infer<typeof AttemptContext>;

// Outcome union per Grader adapter (doc 6 §5): deterministic | self-asserted | judged.
const DeterministicOutcome = z.object({
  adapter: z.literal("deterministic"),
  correct: z.boolean(),
});
const SelfAssertedOutcome = z.object({
  adapter: z.literal("self_asserted"),
  selfGrade: z.enum(["again", "hard", "good", "easy"]),
});
const JudgedOutcome = z.object({
  adapter: z.literal("judged"),
  report: GradeReport,
});
export const AttemptOutcome = z.discriminatedUnion("adapter", [
  DeterministicOutcome,
  SelfAssertedOutcome,
  JudgedOutcome,
]);
export type AttemptOutcome = z.infer<typeof AttemptOutcome>;

const Attempted = z.object({
  kind: z.literal("attempted"),
  item: z.string(),
  activity: z.string(),
  response: z.string(),
  outcome: AttemptOutcome,
  // Latency is logged, never graded on (doc 8).
  latencyMs: z.number().int().nonnegative().optional(),
  hintsUsed: z.number().int().nonnegative(),
  context: AttemptContext,
});

const HintTaken = z.object({
  kind: z.literal("hint_taken"),
  item: z.string(),
  activity: z.string(),
  level: z.number().int().min(1).max(3),
});

const Revealed = z.object({
  kind: z.literal("revealed"),
  item: z.string(),
  // "just tell me" — the offloading metric (plans/10).
  learnerInitiated: z.boolean(),
});

const RatifyVerdict = z.discriminatedUnion("verdict", [
  z.object({ verdict: z.literal("kept") }),
  z.object({ verdict: z.literal("edited"), diff: z.string() }),
  z.object({ verdict: z.literal("dropped") }),
]);

const ItemRatified = z.object({
  kind: z.literal("item_ratified"),
  item: z.string(),
  decision: RatifyVerdict,
});

const SyllabusRatified = z.object({
  kind: z.literal("syllabus_ratified"),
  track: z.string(),
  approved: z.array(z.string()),
  reordered: z.array(z.string()).optional(),
  removed: z.array(z.string()).optional(),
});

const SyllabusProgressed = z.object({
  kind: z.literal("syllabus_progressed"),
  track: z.string(),
  concept: z.string(),
  status: z.enum(["untouched", "in_progress", "done"]),
});

const ExitTicketCompleted = z.object({
  kind: z.literal("exit_ticket_completed"),
  session: z.string(),
  items: z.array(z.string()),
});

export const Signal = z.discriminatedUnion("kind", [
  Attempted,
  HintTaken,
  Revealed,
  ItemRatified,
  SyllabusRatified,
  SyllabusProgressed,
  ExitTicketCompleted,
]);
export type Signal = z.infer<typeof Signal>;

import { z } from "zod";

// The Socratic turn loop's wire shapes (spec 12 §6). One model call per learner action: the agent
// reads TrackState, the model answers with exactly one TutorTurn, the daemon checks it against the
// teaching rules and records it. Levels are computed by the daemon from the graded answers (Checks),
// never claimed by the model. A Track's plan is an ordered list of its subskills (Concepts).

export const QuestionForm = z.enum([
  "recall",
  "predict",
  "explain",
  "flaw",
  "apply",
  "connect",
  "edge",
]);
export type QuestionForm = z.infer<typeof QuestionForm>;

export const QuestionKind = z.enum(["free", "mcq"]);
export type QuestionKind = z.infer<typeof QuestionKind>;

// A short Concept id inside one Track's plan ("halving"); the daemon keeps Concept ids unique across
// Tracks by prefixing the Track id, and the model only ever sees the short form.
export const ConceptKey = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "lowercase letters, digits and dashes, at most 40");

export const Question = z.object({
  concept: ConceptKey.describe("the id of the Concept this question checks"),
  targetLevel: z
    .number()
    .int()
    .min(1)
    .max(5)
    .describe("the level a correct answer is evidence for"),
  form: QuestionForm,
  kind: QuestionKind.describe(
    "free: the learner types an answer; mcq: the learner picks an option",
  ),
  text: z.string().min(1).describe("the one question, plain text, no LaTeX"),
  options: z.array(z.string().min(1)).optional().describe("mcq only: 3 to 5 options"),
  answerIndex: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("mcq only: the index of the right option"),
  modelAnswer: z.string().min(1).describe("a short correct answer, kept for review"),
});
export type Question = z.infer<typeof Question>;

export const Verdict = z.enum(["correct", "partial", "wrong"]);
export type Verdict = z.infer<typeof Verdict>;

export const TurnGrade = z.object({
  verdict: Verdict,
  misconception: z.string().min(1).optional().describe("the wrong idea the answer shows, if any"),
});
export type TurnGrade = z.infer<typeof TurnGrade>;

export const PlanEntry = z.object({ id: ConceptKey, label: z.string().min(1) });
export type PlanEntry = z.infer<typeof PlanEntry>;

// A Track's plan: its subskills in teaching order, set on the first turn.
export const Plan = z.array(PlanEntry).min(4).max(10);
export type Plan = z.infer<typeof Plan>;

// The model's whole turn. `grade` is the verdict on the learner's last free-text answer (the daemon
// grades mcq itself). `explain` is direct teaching, allowed only when a teaching rule permits it.
// `plan` comes on the first turn of a Track only.
export const TutorTurn = z.object({
  grade: TurnGrade.optional(),
  explain: z.string().max(600).optional(),
  question: Question,
  plan: Plan.optional(),
});
export type TutorTurn = z.infer<typeof TutorTurn>;

// The agent sends its turn with the number it creates, so a stale or doubled turn is refused.
export const TutorTurnParams = TutorTurn.extend({ turn: z.number().int().min(1) });
export type TutorTurnParams = z.infer<typeof TutorTurnParams>;

// One learner action in the loop: typed text (an answer, or a message to the tutor), or "just tell
// me" on the open question.
export const AnswerParams = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string().min(1) }),
  z.object({ kind: z.literal("tellMe") }),
]);
export type AnswerParams = z.infer<typeof AnswerParams>;

export const LoopPhase = z.enum(["start", "placement", "teach"]);
export type LoopPhase = z.infer<typeof LoopPhase>;

export const ConceptLevel = z.object({
  id: ConceptKey,
  label: z.string(),
  level: z.number().int().min(0).max(5),
  // A placement answer's level, not yet confirmed by a second check (shown as "3?").
  provisional: z.number().int().min(1).max(5).optional(),
});
export type ConceptLevel = z.infer<typeof ConceptLevel>;

export const Reply = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string() }),
  z.object({ kind: z.literal("tellMe") }),
]);
export type Reply = z.infer<typeof Reply>;

// One tutor turn and what the learner did with it.
export const Exchange = z.object({
  turn: z.number().int().min(1),
  phase: LoopPhase,
  explain: z.string().optional(),
  question: Question,
  reply: Reply.optional(),
  verdict: Verdict.optional(),
  misconception: z.string().optional(),
});
export type Exchange = z.infer<typeof Exchange>;

export const LevelChange = z.object({
  concept: ConceptKey,
  label: z.string(),
  from: z.string(),
  to: z.string(),
});
export type LevelChange = z.infer<typeof LevelChange>;

// Everything the agent and the renderer need about a Track's Socratic loop, read in one call.
// `owed` is true when the tutor must take the next turn: no turn yet, or the last question has a
// reply. `exchanges` are the most recent turns, oldest first.
export const TrackState = z.object({
  track: z.string(),
  topic: z.string(),
  posture: z.enum(["teach", "answer"]),
  targetLevel: z.number().int().min(1).max(5),
  phase: LoopPhase,
  placement: z.object({ asked: z.number().int(), length: z.number().int() }),
  concepts: z.array(ConceptLevel),
  // The Concepts on which the next turn may teach directly (`explain`), by the rules in spec 12 §6.3.
  explainAllowed: z.array(ConceptKey),
  turns: z.number().int().min(0),
  owed: z.boolean(),
  exchanges: z.array(Exchange),
});
export type TrackState = z.infer<typeof TrackState>;

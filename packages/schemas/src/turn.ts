import { z } from "zod";
import { Picture } from "./picture";
import { ConceptKey, Preference, ProfileAnchor, TurnGuidance } from "./profile";
import { RunLanguage } from "./runcode";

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

export const QuestionKind = z.enum(["free", "mcq", "code"]);
export type QuestionKind = z.infer<typeof QuestionKind>;

export { ConceptKey };

// The program of a code question: the code the learner starts from, and the tests the app runs on
// their answer, in a sandbox and with no model. A test is one expression that is true for a right
// answer.
export const CodeTask = z.object({
  language: RunLanguage.describe(
    "JavaScript or TypeScript (QuickJS WASM sandbox), or Python/C/Rust when the rootless Podman runner is enabled",
  ),
  starter: z
    .string()
    .max(2000)
    .describe("the code the learner edits: a stub to complete, or a version with a bug to fix"),
  tests: z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(6)
    .describe("1 to 6 expressions, each true for a right answer, e.g. sum([1, 2]) === 3"),
});
export type CodeTask = z.infer<typeof CodeTask>;

// A read-only code excerpt shown with a question (in any language): syntax-highlighted with line
// numbers and optional highlight markers. Kept on the Question so it survives into re-tests and
// offline `tuitor review`.
export const CodeSnippet = z.object({
  language: z
    .string()
    .min(1)
    .max(30)
    .describe("language id, e.g. python, ts, js, c, cpp, cuda, rust, go, sql, bash"),
  code: z.string().min(1).max(4000).describe("the code excerpt to read, trace, or critique"),
  filename: z.string().min(1).max(160).optional().describe("file path or title for the snippet"),
  startLine: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("first line number shown in the gutter (defaults to 1)"),
  highlightLines: z
    .array(z.number().int().min(1))
    .max(20)
    .optional()
    .describe("1-based line numbers to highlight with a marker"),
});
export type CodeSnippet = z.infer<typeof CodeSnippet>;

// A source file attached to a code-grounded Track (`tuitor learn --file / --dir / --diff`).
export const TrackSource = z.object({
  path: z.string().min(1).max(260),
  language: z.string().min(1).max(30),
  content: z.string().min(1).max(60_000),
});
export type TrackSource = z.infer<typeof TrackSource>;

// A reference into one of the Track's attached source files; the daemon validates the path and
// line range and materializes `question.snippet` from the ground-truth source automatically.
export const SourceRef = z.object({
  path: z.string().min(1).max(260).describe("exact file path from the course sources"),
  startLine: z.number().int().min(1).describe("first 1-based line number to display"),
  endLine: z.number().int().min(1).describe("last 1-based line number to display (inclusive)"),
  highlightLines: z
    .array(z.number().int().min(1))
    .max(20)
    .optional()
    .describe("1-based line numbers within startLine..endLine to highlight with a marker"),
});
export type SourceRef = z.infer<typeof SourceRef>;

// One step of a question's solution.
export const SolutionStep = z.object({
  text: z.string().min(1).max(200).describe("one step, plain text"),
  picture: Picture.optional().describe("only when this step changes what the learner must see"),
});
export type SolutionStep = z.infer<typeof SolutionStep>;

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
    "free: the learner types an answer; mcq: the learner picks an option; code: the learner writes code that the app tests",
  ),
  text: z.string().min(1).describe("the one question, plain text, no LaTeX"),
  picture: Picture.optional().describe("what the learner must look at to answer"),
  snippet: CodeSnippet.optional().describe(
    "read-only code excerpt to read, trace, or critique in any language (stays on the review card)",
  ),
  sourceRef: SourceRef.optional().describe(
    "slice exact lines from the course's attached source files; the app fills snippet automatically",
  ),
  options: z.array(z.string().min(1)).optional().describe("mcq only: 3 to 5 options"),
  answerIndex: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("mcq only: the index of the right option"),
  code: CodeTask.optional().describe("code only: the starter code and the tests"),
  steps: z
    .array(SolutionStep)
    .min(2)
    .max(6)
    .optional()
    .describe(
      "free only: the whole solution of this question, one step each, the result only in the last one",
    ),
  rubric: z
    .array(z.string().min(1).max(200))
    .min(2)
    .max(4)
    .optional()
    .describe(
      "free questions: 2 to 4 concrete grading criteria locked before the learner answers (hidden from the learner)",
    ),
  modelAnswer: z
    .string()
    .min(1)
    .describe("a short correct answer, kept for review; for code, the whole right program"),
});
export type Question = z.infer<typeof Question>;

export const Verdict = z.enum(["correct", "partial", "wrong"]);
export type Verdict = z.infer<typeof Verdict>;

export const GradeEvidence = z.object({
  matched: z
    .array(z.string().min(1).max(200))
    .max(6)
    .describe("rubric criteria the learner's reply satisfied"),
  missing: z
    .array(z.string().min(1).max(200))
    .max(6)
    .describe("rubric criteria the learner's reply missed or got wrong"),
  quote: z
    .string()
    .min(1)
    .max(300)
    .describe("verbatim phrase from the learner's reply justifying the grade"),
});
export type GradeEvidence = z.infer<typeof GradeEvidence>;

export const TurnGrade = z.object({
  verdict: Verdict,
  misconception: z
    .string()
    .min(1)
    .optional()
    .describe(
      "the wrong idea the answer shows, or what a partial answer misses; the learner sees it",
    ),
  evidence: GradeEvidence.optional().describe(
    "required when the open question had a rubric: matched/missing criteria and a verbatim quote from the learner's reply",
  ),
});
export type TurnGrade = z.infer<typeof TurnGrade>;

export const PlanEntry = z.object({
  id: ConceptKey,
  label: z.string().min(1),
  dependsOn: z
    .array(ConceptKey)
    .max(6)
    .optional()
    .describe("optional prerequisite concept ids from this plan"),
});
export type PlanEntry = z.infer<typeof PlanEntry>;

// A Track's plan: its subskills in teaching order, set on the first turn.
export const Plan = z.array(PlanEntry).min(4).max(10);
export type Plan = z.infer<typeof Plan>;

export const ReplyAction = z.enum(["grade", "clarify", "pivot"]);
export type ReplyAction = z.infer<typeof ReplyAction>;

// The model's whole turn. `grade` is the verdict on the learner's last free-text answer (the daemon
// grades mcq and code itself). `replyAction` lets the tutor handle clarifying questions ("clarify",
// keeping the open check open) or explicit topic pivots ("pivot", dismissing an unattempted check
// without penalty). `explain` + optional `explainPicture` teach directly — either leading into a
// question OR as a pure teaching/calibration turn without forcing a quiz question on every turn.
export const TutorTurn = z.object({
  replyAction: ReplyAction.optional().describe(
    "when a free question is open: 'grade' (default when grading), 'clarify' (answer the learner's question in explain and keep the open question open), or 'pivot' (dismiss the unattempted question without penalty and move on)",
  ),
  grade: TurnGrade.optional(),
  explain: z.string().max(2400).optional(),
  explainConcept: ConceptKey.optional().describe(
    "concept id this explanation teaches (required on a pure teach turn with no question)",
  ),
  explainPicture: Picture.optional().describe(
    "visual diagram (blocks, graph, plot, formula, or drawing) shown directly inside your explanation",
  ),
  question: Question.optional().describe(
    "the next check; may be omitted for a pure teaching/calibration turn (with explain), when finishing the course, or when a re-test is due",
  ),
  plan: Plan.optional(),
  completeCourse: z
    .boolean()
    .optional()
    .describe(
      "in capstone phase: set true when the learner finishes or opts to conclude the course",
    ),
  savePreference: z
    .object({
      scope: z.enum(["global", "track"]),
      rule: z.string().min(1).max(240),
    })
    .optional()
    .describe("save an explicit learning preference the learner stated (e.g. 'teach me visually')"),
  saveAnchor: z
    .object({
      domain: z.string().min(1).max(60),
      summary: z.string().min(1).max(240),
    })
    .optional()
    .describe(
      "save background expertise the learner stated (e.g. domain 'OS', summary 'knows virtual memory page tables')",
    ),
});
export type TutorTurn = z.infer<typeof TutorTurn>;

// The agent sends its turn with the number it creates, so a stale or doubled turn is refused.
// `ackNotes` tells the daemon how many queued mid-flight steering notes the agent actually saw
// in trackState, so a note typed while the LLM was in flight is never cleared unread.
export const TutorTurnParams = TutorTurn.extend({
  turn: z.number().int().min(1),
  ackNotes: z.number().int().min(0).optional(),
});
export type TutorTurnParams = z.infer<typeof TutorTurnParams>;

// The app's run of code against a code question's tests: whether each test passed, in order, any
// exception thrown by each test, and the error when the code itself did not run.
export const TestRun = z.object({
  passed: z.array(z.boolean()),
  errors: z.array(z.string().nullable()).optional(),
  error: z.string().optional(),
  // True when the code runner itself failed (disabled, missing image, podman error); never grade as wrong.
  infraError: z.boolean().optional(),
});
export type TestRun = z.infer<typeof TestRun>;

// The learner's code, sent from the code editor (never from the composer, so a typed message is never
// run as code).
const Code = z.string().min(1).max(4000, "longer than 4000 characters");
const CodeAnswer = z.object({ kind: z.literal("code"), code: Code });

// Typed text, and "just tell me". Either one closes the open question, so on a code question the code
// the learner has not submitted goes with it as the `draft`: recorded and shown to the tutor, not graded.
const TextAnswer = z.object({
  kind: z.literal("text"),
  text: z.string().min(1),
  draft: Code.optional(),
});
const TellMe = z.object({ kind: z.literal("tellMe"), draft: Code.optional() });

// One learner action in the loop: typed text (an answer, or a message to the tutor), "just tell me" on
// the open question, or code for a code question. `turn` is the open question on the learner's screen, so
// an answer cannot land on a question that they did not see; there is none in an `ask` sitting, or while
// the tutor owes a turn.
const OnTurn = { turn: z.number().int().min(1).optional() };
export const AnswerParams = z.discriminatedUnion("kind", [
  TextAnswer.extend(OnTurn),
  TellMe.extend(OnTurn),
  CodeAnswer.extend(OnTurn),
]);
export type AnswerParams = z.infer<typeof AnswerParams>;

// The code in the editor of the open code question when the learner quits: the daemon keeps it with the
// question of that turn, and the editor opens with it next time. No `code` means there is none to keep.
export const SaveDraftParams = z.object({ turn: z.number().int().min(1), code: Code.optional() });
export type SaveDraftParams = z.infer<typeof SaveDraftParams>;

// The learner opens step `step` (from 1) of the solution of the open question. A step that is open
// already stays open, so a key pressed twice opens one step.
export const ShowStepParams = z.object({
  turn: z.number().int().min(1),
  step: z.number().int().min(1),
});
export type ShowStepParams = z.infer<typeof ShowStepParams>;

// The phase the next turn runs in: no plan yet, teach loop (with 1-turn warm start), optional
// capstone synthesis once every Concept hits target level, or done. Legacy placement/final remain
// accepted for existing SQLite rows.
export const LoopPhase = z.enum(["start", "placement", "teach", "capstone", "final", "done"]);
export type LoopPhase = z.infer<typeof LoopPhase>;

// The phase a turn row was asked in. `review` rows come from `tuitor review`: they are not part of the
// lesson, and like a re-test their verdicts can only lower a level.
export const RowPhase = z.enum(["placement", "teach", "capstone", "final", "review"]);
export type RowPhase = z.infer<typeof RowPhase>;

export const TurnKind = z.enum(["check", "teach", "closing"]);
export type TurnKind = z.infer<typeof TurnKind>;

export const TurnStatus = z.enum(["active", "dismissed"]);
export type TurnStatus = z.infer<typeof TurnStatus>;

export const Clarification = z.object({
  question: z.string(),
  answer: z.string(),
  picture: Picture.optional(),
});
export type Clarification = z.infer<typeof Clarification>;

export const ConceptLevel = z.object({
  id: ConceptKey,
  label: z.string(),
  level: z.number().int().min(0).max(5),
  // A placement answer's level, not yet confirmed by a second check (shown as "3?").
  provisional: z.number().int().min(1).max(5).optional(),
});
export type ConceptLevel = z.infer<typeof ConceptLevel>;

// A Concept as the tutor sees it. At target level 5, a Concept at level 4 also has the question forms
// that level 5 still needs a right answer to, at target 5.
export const TrackConcept = ConceptLevel.extend({
  formsLeft: z.array(QuestionForm).optional(),
});
export type TrackConcept = z.infer<typeof TrackConcept>;

// A recorded reply. Code is kept with the app's run of its tests.
export const Reply = z.discriminatedUnion("kind", [
  TextAnswer.extend({ text: z.string() }),
  TellMe,
  CodeAnswer.extend({ run: TestRun }),
]);
export type Reply = z.infer<typeof Reply>;

// One lesson question and what the learner did with it. `retestOf` names the card (its turn) when the app
// asked the question again from a card (a re-test). `draft` is the code kept from an earlier sitting
// while the question has no reply. `stepsSeen` counts the steps of the solution that the learner opened
// before the reply; `stepsAllowed`, on the open question only, how many they can.
export const Exchange = z.object({
  turn: z.number().int().min(1),
  phase: RowPhase,
  turnKind: TurnKind.optional(),
  status: TurnStatus.optional(),
  concept: ConceptKey.optional(),
  retestOf: z.number().int().min(1).optional(),
  explain: z.string().optional(),
  explainPicture: Picture.optional(),
  question: Question.optional(),
  clarifications: z.array(Clarification).optional(),
  draft: Code.optional(),
  stepsSeen: z.number().int().min(0).optional(),
  stepsAllowed: z.number().int().min(0).optional(),
  reply: Reply.optional(),
  verdict: Verdict.optional(),
  misconception: z.string().optional(),
  evidence: GradeEvidence.optional(),
});
export type Exchange = z.infer<typeof Exchange>;

export const LevelChange = z.object({
  concept: ConceptKey,
  label: z.string(),
  from: z.string(),
  to: z.string(),
});
export type LevelChange = z.infer<typeof LevelChange>;

// A Track's skill map for `tuitor model` (spec 12 §6.4): the plan's Concepts with their levels, the
// cards due on each, and the misconceptions the answers showed. `overall` is how far the levels are
// toward the target, 0–1 (each Concept counts up to the target); undefined with no plan yet.
export const SkillMap = z.object({
  track: z.string(),
  topic: z.string(),
  targetLevel: z.number().int().min(1).max(5),
  phase: LoopPhase,
  overall: z.number().min(0).max(1).optional(),
  focusConcept: ConceptKey.optional(),
  concepts: z.array(
    ConceptLevel.extend({
      due: z.number().int().min(0),
      misconceptions: z.array(z.string()),
    }),
  ),
});
export type SkillMap = z.infer<typeof SkillMap>;

// One course on the home screen, newest first: how far its levels are toward the target (undefined
// before the tutor sets the plan), whether the course is done, and how many of its cards are due.
export const TrackSummary = z.object({
  id: z.string(),
  topic: z.string(),
  overall: z.number().min(0).max(1).optional(),
  complete: z.boolean(),
  due: z.number().int().min(0),
});
export type TrackSummary = z.infer<typeof TrackSummary>;

// A Concept the learner missed most, for the summary when the course is done.
export const WeakArea = z.object({
  id: ConceptKey,
  label: z.string(),
  misses: z.number().int().min(1),
  misconceptions: z.array(z.string()),
});
export type WeakArea = z.infer<typeof WeakArea>;

// Everything the agent and the renderer need about a Track's Socratic loop, read in one call.
// `owed` is true when the tutor must take the next turn: no turn yet, or the last lesson question has
// a reply (never when the course is done). `exchanges` are the most recent lesson questions, oldest
// first: no reviews, though `turns` counts them. `final` counts the current final-test run and names the
// Concepts it has not asked about yet. `endsIfCorrect`: grading the learner's last answer correct
// completes the course.
export const TrackState = z.object({
  track: z.string(),
  topic: z.string(),
  posture: z.enum(["teach", "answer"]),
  targetLevel: z.number().int().min(1).max(5),
  phase: LoopPhase,
  placement: z.object({ asked: z.number().int(), length: z.number().int() }),
  final: z.object({
    asked: z.number().int(),
    length: z.number().int(),
    left: z.array(ConceptKey),
  }),
  concepts: z.array(TrackConcept),
  // The Concepts on which the next turn may teach directly (`explain`), by the rules in spec 12 §6.3.
  explainAllowed: z.array(ConceptKey),
  turns: z.number().int().min(0),
  owed: z.boolean(),
  endsIfCorrect: z.boolean(),
  retestAfterGrade: z.boolean().optional(),
  focusConcept: ConceptKey.optional(),
  runnableLanguages: z.array(RunLanguage).optional(),
  weakest: z.array(WeakArea),
  sources: z.array(TrackSource).optional(),
  // Code-enforced session allowlists from user CLI flags / verbatim topic (Spec 20 PR 3).
  allowedPaths: z.array(z.string().min(1)).optional(),
  allowedUrls: z.array(z.string().min(1)).optional(),
  // True when the learner has >1 course in SQLite (enables optional `recall_knowledge` tool).
  hasOtherTracks: z.boolean().optional(),
  preferences: z.array(Preference).optional(),
  anchors: z.array(ProfileAnchor).optional(),
  pendingNotes: z.array(z.string()).optional(),
  guidance: TurnGuidance.optional(),
  exchanges: z.array(Exchange),
});
export type TrackState = z.infer<typeof TrackState>;

// A card due for review: what the review screen shows.
export const DueCard = z.object({
  track: z.string(),
  topic: z.string(),
  card: z.number().int().min(1),
  label: z.string(),
  question: Question,
});
export type DueCard = z.infer<typeof DueCard>;

// The learner's answer to a review card: typed text, or code for a code card; for a free card also
// their own grade after they saw the model answer (the daemon grades a multiple-choice answer and runs
// the tests of a code card itself).
export const ReviewCardParams = z.object({
  track: z.string(),
  card: z.number().int().min(1),
  reply: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("text"), text: z.string() }),
    CodeAnswer,
  ]),
  self: Verdict.optional(),
});
export type ReviewCardParams = z.infer<typeof ReviewCardParams>;

// `run` is the test run of a code card's answer.
export const ReviewCardResult = z.object({
  verdict: Verdict,
  changes: z.array(LevelChange),
  run: TestRun.optional(),
});
export type ReviewCardResult = z.infer<typeof ReviewCardResult>;

// A card's FSRS state (ts-fsrs Card, FSRS-6). Dates are ISO strings; the daemon injects the clock,
// never this schema.
export const FsrsState = z.object({
  due: z.string(),
  stability: z.number(),
  difficulty: z.number(),
  scheduledDays: z.number(),
  learningSteps: z.number().int().nonnegative(),
  reps: z.number().int().nonnegative(),
  lapses: z.number().int().nonnegative(),
  state: z.enum(["new", "learning", "review", "relearning"]),
  lastReview: z.string().optional(),
});
export type FsrsState = z.infer<typeof FsrsState>;

// The FSRS grade a verdict maps to (ts-fsrs Rating).
export const FsrsGrade = z.enum(["again", "hard", "good", "easy"]);
export type FsrsGrade = z.infer<typeof FsrsGrade>;

// Focus a Track on a specific Concept (by id or label; resolved to canonical ConceptKey in Registrar),
// or clear focus with null.
export const SetFocusParams = z.object({
  track: z.string().optional(),
  concept: z.string().min(1).nullable(),
});
export type SetFocusParams = z.infer<typeof SetFocusParams>;

// Learner-driven curriculum edits: add or remove a Concept from the Track's plan (kept within 4..10).
export const UpdatePlanParams = z.object({
  track: z.string().optional(),
  add: PlanEntry.optional(),
  remove: ConceptKey.optional(),
});
export type UpdatePlanParams = z.infer<typeof UpdatePlanParams>;

// A non-destructive side clarification (`? <question>`) asked while a question (e.g. a code editor) stays open.
export const SideQuestionParams = z.object({
  question: z.string().min(1).max(2000),
  draft: Code.optional(),
});
export type SideQuestionParams = z.infer<typeof SideQuestionParams>;

// Exported study notes for a Track (`tuitor export`): offline, zero tokens.
export const TrackExport = z.object({
  track: z.string(),
  topic: z.string(),
  targetLevel: z.number().int().min(1).max(5),
  phase: LoopPhase,
  overall: z.number().min(0).max(1).optional(),
  exportedAtMs: z.number().int(),
  sources: z.array(z.object({ path: z.string(), language: z.string() })),
  concepts: SkillMap.shape.concepts,
  cards: z.array(
    z.object({
      turn: z.number().int().min(1),
      concept: ConceptKey,
      label: z.string(),
      targetLevel: z.number().int().min(1).max(5),
      verdict: Verdict.optional(),
      misconception: z.string().optional(),
      question: Question,
      explain: z.string().optional(),
    }),
  ),
});
export type TrackExport = z.infer<typeof TrackExport>;

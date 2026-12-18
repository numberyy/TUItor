import { z } from "zod";
import { Provenance } from "./common";
import { Exchange } from "./turn";

// Item content schema v1 (plans/11 §4). A reviewable thing: born as a proposal,
// becomes real only after ratification, then enters the schedule. Carries everything
// offline review needs to re-mount it with no model available.

export const ITEM_VERSION = 1;

// Binds the Grader adapter (doc 6 §5): deterministic | self-asserted | judged.
export const GraderType = z.enum(["deterministic", "self_asserted", "judged"]);
export type GraderType = z.infer<typeof GraderType>;

// Type-specific body, discriminated on content `format`.
// answerIndex must point AT an option — an out-of-range index is a malformed Item, refused at the
// schema seam (propose validates body against this), so nothing downstream (grading, export) has to
// handle a corrupt MCQ. Zod 4's discriminatedUnion accepts this refined member.
const McqBody = z
  .object({
    format: z.literal("mcq"),
    options: z.array(z.string()).min(2),
    answerIndex: z.number().int().nonnegative(),
  })
  .refine((b) => b.answerIndex < b.options.length, {
    message: "answerIndex must be within options",
    path: ["answerIndex"],
  });
const ClozeBody = z.object({
  format: z.literal("cloze"),
  text: z.string(),
  blanks: z.array(z.string()).min(1),
});
// code_task body. `starter` is the source the editor mounts (read-only for predict-output,
// editable for fix-this/fill-in-blank). `executionCheck` is the check expression (v0.1; a
// JS expression appended after the learner's source that must evaluate truthy). `activity`
// (v0.2, additive — absent reads as the v0.1 default "fix_this") names the shape the editor
// drives and how execution grades it (plans/11 §4 code-task; doc 3 UX): predict_output runs
// the read-only `starter` and compares the learner's predicted stdout to the actual run;
// fix_this/fill_in_blank run the learner's edited source against `executionCheck`. For
// fill_in_blank `region` (additive) marks the single editable hole as a `{start,end}` character
// span into `starter`; absent (or for the other shapes) the whole source is editable. An object
// (not a [start,end] tuple) so the tool schema stays valid for every provider — OpenAI-style
// function calling rejects positional-tuple `items` arrays.
export const CodeActivity = z.enum(["predict_output", "fix_this", "fill_in_blank"]);
export type CodeActivity = z.infer<typeof CodeActivity>;
const CodeTaskBody = z.object({
  format: z.literal("code_task"),
  starter: z.string().optional(),
  executionCheck: z.string(),
  activity: CodeActivity.optional(),
  region: z
    .object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })
    .optional(),
});
const FlashcardBody = z.object({
  format: z.literal("flashcard"),
  back: z.string(),
});
// The judge rubric (v0.2; prerequisites §3) — pre-authored on the explain-back Item like its
// hints, so the daemon judge grades without ever waking the tutor. `criteria` are the checkpoints
// the judge weighs the learner's explanation against; `confidenceThreshold` is the floor below
// which the judge DOES NOT grade — it defers to the learner's self-grade with its rationale shown
// (a guessing judge corrupts months of scheduling, so the floor is load-bearing, plans/08). Stored
// on the body; versioned and additive like every schema. An explain-back without a rubric (every
// v0.1 explain-back) is still valid and ALWAYS defers to the learner — absent rubric = no judging.
export const JUDGE_RUBRIC_VERSION = 1;
export const JudgeRubric = z.object({
  version: z.literal(JUDGE_RUBRIC_VERSION),
  criteria: z.array(z.object({ id: z.string(), description: z.string() })).min(1),
  confidenceThreshold: z.number().min(0).max(1),
});
export type JudgeRubric = z.infer<typeof JudgeRubric>;

const ExplainBackBody = z.object({
  format: z.literal("explain_back"),
  rubric: z.string(),
  // The judge rubric (v0.2, additive — absent on every v0.1 explain-back, which then always defers
  // to the learner). The `rubric` string above is the human-readable prompt the learner reads; this
  // structured `judgeRubric` is what the daemon judge grades against. Two distinct things, not a
  // repurpose: one is shown, one is graded by.
  judgeRubric: JudgeRubric.optional(),
});
export const ItemBody = z.discriminatedUnion("format", [
  McqBody,
  ClozeBody,
  CodeTaskBody,
  FlashcardBody,
  ExplainBackBody,
]);
export type ItemBody = z.infer<typeof ItemBody>;

// The closed set of body formats, named so other schemas (the extension manifest's grader
// declaration) can bind to it without re-listing the literals. Additive: a new body variant
// appends here; nothing repurposes a format string.
export const BodyFormat = z.enum(["mcq", "cloze", "code_task", "flashcard", "explain_back"]);
export type BodyFormat = z.infer<typeof BodyFormat>;

// Pre-authored hint ladder (plans/11 §4): levels 1–3, delivered instantly and offline,
// escalation state server-side. Required for review-eligible Items — all v0.1 Items
// are review-eligible, so the schema requires exactly levels 1, 2, 3.
export const Hint = z.object({
  level: z.number().int().min(1).max(3),
  text: z.string().min(1),
});
export const HintLadder = z
  .array(Hint)
  .length(3)
  .refine(
    (hints) => [1, 2, 3].every((l) => hints.some((h) => h.level === l)),
    "review-eligible Items require hint levels 1, 2, and 3",
  );
export type HintLadder = z.infer<typeof HintLadder>;

// What offline review re-mounts (doc 6 §1): a Prefab invocation or a Scene spec.
export const ArtifactRef = z.discriminatedUnion("artifact", [
  z.object({
    artifact: z.literal("prefab"),
    name: z.string(),
    props: z.record(z.string(), z.unknown()),
  }),
  z.object({ artifact: z.literal("scene"), sceneId: z.string() }),
]);
export type ArtifactRef = z.infer<typeof ArtifactRef>;

// FSRS state container (ts-fsrs Card, FSRS-6). Numbers only — carries no taint.
// Dates are ISO strings; the daemon injects the clock, never this schema.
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

export const ItemStatus = z.enum(["proposed", "ratified", "scheduled"]);
export type ItemStatus = z.infer<typeof ItemStatus>;

// Struggle-seeded curriculum metadata (v0.2; doc 8 honesty header; prerequisites §2). When the
// struggle picture (Digest) showed the learner fighting the material, a proposed Item may carry
// the system's conservative inference: a coarse difficulty estimate (NOT a numeric scale — there
// is no evidence to calibrate one) and the misconception tags the struggle pointed at. These are
// pure curriculum metadata: logged, shown on the ratify card so the learner sees what the system
// inferred, stored on the Item. They MUST NOT touch FSRS state or parameters — an Item proposed
// with `difficultyEstimate: "struggled"` schedules with byte-identical FSRS init to a normal one
// (asserted by test). The misconception tags reference the per-Track controlled vocabulary
// (plans/11 §5) — existing tags or freshly minted ones, never free-form strings; the seam that
// proposes the Item validates them against the vocabulary.
export const DifficultyEstimate = z.enum(["struggled", "normal"]);
export type DifficultyEstimate = z.infer<typeof DifficultyEstimate>;

// graderType binds the body.format (plans/11 §4; doc 6 §5): the type and body are one
// coupled choice, not two independent fields. deterministic ↔ {mcq, cloze, code_task},
// self_asserted ↔ flashcard, judged ↔ explain_back. An incoherent pairing (e.g. a judged
// MCQ) is not a real Item and must refuse at the schema seam where propose() parses.
export const GRADER_FORMATS: Record<GraderType, ItemBody["format"][]> = {
  deterministic: ["mcq", "cloze", "code_task"],
  self_asserted: ["flashcard"],
  judged: ["explain_back"],
};

export const Item = z
  .object({
    version: z.literal(ITEM_VERSION),
    id: z.string(),
    graderType: GraderType,
    status: ItemStatus,
    prompt: z.string().min(1),
    body: ItemBody,
    hints: HintLadder,
    artifactRef: ArtifactRef,
    conceptLinks: z.array(z.string()).min(1),
    episodeAnchor: z.string(),
    provenance: Provenance,
    fsrs: FsrsState.optional(),
    // Struggle-seeded curriculum metadata (v0.2, additive). Optional — most Items carry neither.
    // Never feeds FSRS (doc 8).
    difficultyEstimate: DifficultyEstimate.optional(),
    suggestedMisconceptions: z.array(z.string()).optional(),
  })
  .refine((item) => GRADER_FORMATS[item.graderType].includes(item.body.format), {
    path: ["body", "format"],
    message: "graderType does not admit this body format",
  });
export type Item = z.infer<typeof Item>;

// The Anki export bridge read's response (v0.4 ecosystem bridge): every scheduled Item plus the
// Concept-id -> label map the CLI turns into Anki tags. Versioned/additive like every Dispatch shape;
// the CLI parses the response against this before deriving rows. EXPORT/DISPLAY read — text-bearing but
// never loaded into a session (ADR-0020 note on the route), so it carries no taint.
export const ExportItems = z.object({
  items: z.array(Item),
  labels: z.record(z.string(), z.string()),
});
export type ExportItems = z.infer<typeof ExportItems>;

// The durable learner-state backup read's response (v0.5 DATA-OWNERSHIP: own your data, local-first):
// the raw rows the CLI serializes to a JSONL file — every Subject, every Track, its Concepts, ALL its
// Items (every status, so the backup is genuinely durable), and the grade_reports (review history).
// Versioned/additive like every Dispatch shape; the CLI parses the response against this before tagging
// each row with a "kind" and writing the local file. EXPORT read — text-bearing but never loaded into a
// session (ADR-0020 note on the route), so it carries no taint.
export const ExportState = z.object({
  subjects: z.array(z.object({ id: z.string(), label: z.string() })),
  tracks: z.array(z.object({ id: z.string(), topic: z.string(), subject: z.string().nullable() })),
  concepts: z.array(z.object({ id: z.string(), track: z.string(), label: z.string() })),
  items: z.array(Item),
  grades: z.array(z.object({ item: z.string(), fsrsGrade: z.string(), recordedMs: z.number() })),
  // The Socratic loop's record (spec 12 §6): every question, reply and verdict, per Track.
  exchanges: z.array(Exchange.extend({ track: z.string() })),
});
export type ExportState = z.infer<typeof ExportState>;

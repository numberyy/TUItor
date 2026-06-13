import { z } from "zod";
import { Provenance } from "./common";

// Item content schema v1 (plans/11 §4). A reviewable thing: born as a proposal,
// becomes real only after ratification, then enters the schedule. Carries everything
// offline review needs to re-mount it with no model available.

export const ITEM_VERSION = 1;

// Binds the Grader adapter (doc 6 §5): deterministic | self-asserted | judged.
export const GraderType = z.enum(["deterministic", "self_asserted", "judged"]);
export type GraderType = z.infer<typeof GraderType>;

// Type-specific body, discriminated on content `format`.
const McqBody = z.object({
  format: z.literal("mcq"),
  options: z.array(z.string()).min(2),
  answerIndex: z.number().int().nonnegative(),
});
const ClozeBody = z.object({
  format: z.literal("cloze"),
  text: z.string(),
  blanks: z.array(z.string()).min(1),
});
const CodeTaskBody = z.object({
  format: z.literal("code_task"),
  starter: z.string().optional(),
  executionCheck: z.string(),
});
const FlashcardBody = z.object({
  format: z.literal("flashcard"),
  back: z.string(),
});
const ExplainBackBody = z.object({
  format: z.literal("explain_back"),
  rubric: z.string(),
});
export const ItemBody = z.discriminatedUnion("format", [
  McqBody,
  ClozeBody,
  CodeTaskBody,
  FlashcardBody,
  ExplainBackBody,
]);
export type ItemBody = z.infer<typeof ItemBody>;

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
  })
  .refine((item) => GRADER_FORMATS[item.graderType].includes(item.body.format), {
    path: ["body", "format"],
    message: "graderType does not admit this body format",
  });
export type Item = z.infer<typeof Item>;

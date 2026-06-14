import { z } from "zod";

// Worked-example / step-reveal prefab props v1 (audit P0-2; pre-v1 audit §2c, §5 P0-2). The first
// interactive prefab that is an ENCODING event rather than an assessment: today every interactive
// prefab is an assessment widget (quiz/flashcard/editor/ratify/exitticket/explain-back), so "make the
// learner act" was structurally synonymous with "quiz them" — there was no ICAP active-manipulation rung.
// This prefab is a guided example whose path of least resistance is study-then-predict: the learner walks
// an ordered sequence of steps, and each step may gate its reveal behind a prediction (predict-then-reveal,
// the one mechanism that forces engagement before the answer). It satisfies the encode-before-test gate
// (audit P0-1) as a legitimate prior encoding moment on the Concept.
//
// Versioned/additive like every schema. This is the SHARED props schema; the renderer registry reuses it
// (the way it already reuses HintLadder/AttemptContext) so the wire validation and the prefab's TS types
// cannot drift. The standard attempt fields (item/activity/context/hints) are composed in the registry
// alongside the other interactive prefabs — this module owns only the worked-example-specific shape.

export const WORKED_EXAMPLE_VERSION = 1;

// One step of the walkthrough. `content` is the markdown shown when the step is revealed. `predict`, when
// present, gates the reveal behind a learner prediction: `predictPrompt` is what the learner is asked to
// predict before `content` is shown (study-then-predict). A step without `predict` is a plain study step
// (read-and-advance) — used for the orient/anchor and final-summary steps that bracket the predicted ones.
export const WorkedExampleStep = z.object({
  content: z.string(),
  predict: z
    .object({
      predictPrompt: z.string(),
    })
    .optional(),
});
export type WorkedExampleStep = z.infer<typeof WorkedExampleStep>;

// The worked-example-specific props. The registry composes this with the standard AttemptFields
// (item/activity/context/hints) — kept out of this module so the schema package does not depend on the
// renderer's field-composition convention, mirroring how QuizProps' shared parts live here while the
// composition lives in the registry.
export const WorkedExampleProps = z.object({
  version: z.literal(WORKED_EXAMPLE_VERSION),
  prompt: z.string(),
  steps: z.array(WorkedExampleStep).min(1),
  // Warm-resume restore (ADR-0013): the step the learner had walked to and any in-progress prediction text,
  // re-seeded on re-mount so the walkthrough comes back exactly as it was. -1 is the base state (before any
  // step), mirroring the Scene walkthrough's base-step convention. Absent on a fresh mount; the daemon's
  // Canvas snapshot carries handle + placement, this per-prefab UI state rides the re-mount.
  restore: z
    .object({
      step: z.number().int().min(-1).optional(),
      prediction: z.string().optional(),
    })
    .optional(),
});
export type WorkedExampleProps = z.infer<typeof WorkedExampleProps>;

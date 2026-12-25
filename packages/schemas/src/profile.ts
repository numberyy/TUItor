import { z } from "zod";

// A short Concept id inside one Track's plan ("halving"); the daemon keeps Concept ids unique across
// Tracks by prefixing the Track id, and the model only ever sees the short form.
export const ConceptKey = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "lowercase letters, digits and dashes, at most 40");
export type ConceptKey = z.infer<typeof ConceptKey>;

// Learner Profile & Cross-Track Knowledge Overview schemas (Spec 20 Part 4).
// Explicit user preferences and background anchors live in additive SQLite tables alongside
// honest factual stats computed deterministically from existing Track/Turn/Card rows.

export const Preference = z.object({
  id: z.string().min(1),
  // "global" applies to all courses; otherwise a specific Track id.
  scope: z.string().min(1),
  rule: z.string().min(1).max(240),
  createdAtMs: z.number().int().nonnegative(),
});
export type Preference = z.infer<typeof Preference>;

export const ProfileAnchor = z.object({
  id: z.string().min(1),
  domain: z.string().min(1).max(60),
  summary: z.string().min(1).max(240),
  updatedAtMs: z.number().int().nonnegative(),
});
export type ProfileAnchor = z.infer<typeof ProfileAnchor>;

export const CheckKindStats = z.object({
  kind: z.enum(["free", "mcq", "code"]),
  total: z.number().int().nonnegative(),
  correct: z.number().int().nonnegative(),
});
export type CheckKindStats = z.infer<typeof CheckKindStats>;

export const ProfileStats = z.object({
  tracks: z.number().int().nonnegative(),
  conceptsMastered: z.number().int().nonnegative(),
  conceptsInProgress: z.number().int().nonnegative(),
  cardsDue: z.number().int().nonnegative(),
  openMisconceptions: z.number().int().nonnegative(),
  accuracyByKind: z.array(CheckKindStats),
});
export type ProfileStats = z.infer<typeof ProfileStats>;

export const LearnerProfile = z.object({
  preferences: z.array(Preference),
  anchors: z.array(ProfileAnchor),
  stats: ProfileStats,
});
export type LearnerProfile = z.infer<typeof LearnerProfile>;

export const KnowledgeStatus = z.enum(["mastered_fresh", "mastered_fading", "in_progress"]);
export type KnowledgeStatus = z.infer<typeof KnowledgeStatus>;

export const KnowledgeConcept = z.object({
  track: z.string(),
  topic: z.string(),
  concept: ConceptKey,
  label: z.string(),
  level: z.number().int().min(0).max(5),
  provisional: z.number().int().min(1).max(5).optional(),
  targetLevel: z.number().int().min(1).max(5),
  due: z.number().int().nonnegative(),
  status: KnowledgeStatus,
  misconceptions: z.array(z.string()),
});
export type KnowledgeConcept = z.infer<typeof KnowledgeConcept>;

export const KnowledgeMisconception = z.object({
  track: z.string(),
  topic: z.string(),
  concept: ConceptKey,
  label: z.string(),
  misconception: z.string(),
});
export type KnowledgeMisconception = z.infer<typeof KnowledgeMisconception>;

export const KnowledgeOverview = z.object({
  profile: LearnerProfile,
  masteredFresh: z.array(KnowledgeConcept),
  masteredFading: z.array(KnowledgeConcept),
  inProgress: z.array(KnowledgeConcept),
  openMisconceptions: z.array(KnowledgeMisconception),
});
export type KnowledgeOverview = z.infer<typeof KnowledgeOverview>;

export const SavePreferenceParams = z.object({
  scope: z.string().min(1).default("global"),
  rule: z.string().min(1).max(240),
});
export type SavePreferenceParams = z.infer<typeof SavePreferenceParams>;

export const RemovePreferenceParams = z.object({
  id: z.string().min(1),
});
export type RemovePreferenceParams = z.infer<typeof RemovePreferenceParams>;

export const SaveAnchorParams = z.object({
  domain: z.string().min(1).max(60),
  summary: z.string().min(1).max(240),
});
export type SaveAnchorParams = z.infer<typeof SaveAnchorParams>;

export const RemoveAnchorParams = z.object({
  id: z.string().min(1),
});
export type RemoveAnchorParams = z.infer<typeof RemoveAnchorParams>;

// Pedagogical guidance computed purely by @tuitor/orchestrator and carried on TrackState.
export const TeachingPosture = z.enum([
  "calibrate",
  "teach_first",
  "scaffolded",
  "challenge",
  "teach_back",
  "capstone",
]);
export type TeachingPosture = z.infer<typeof TeachingPosture>;

export const TurnGuidance = z.object({
  posture: TeachingPosture,
  recommendedConcept: ConceptKey.optional(),
  prerequisiteRepair: z
    .object({
      concept: ConceptKey,
      label: z.string(),
      reason: z.string(),
    })
    .optional(),
  allowPureTeach: z.boolean(),
  suggestVisual: z.boolean(),
  instructions: z.array(z.string()),
});
export type TurnGuidance = z.infer<typeof TurnGuidance>;

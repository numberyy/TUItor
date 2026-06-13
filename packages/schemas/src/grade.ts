import { z } from "zod";

// FSRS grade enum (ts-fsrs Rating, doc 8). One field of the GradeReport.
export const FsrsGrade = z.enum(["again", "hard", "good", "easy"]);
export type FsrsGrade = z.infer<typeof FsrsGrade>;

// The Grader's output (doc 6 §5). Carries the FSRS grade plus confidence and the
// misconception tag that episodic memory is made of. Consumers may ignore fields.
export const GradeReport = z.object({
  fsrsGrade: FsrsGrade,
  confidence: z.number().min(0).max(1).optional(),
  misconception: z.string().optional(),
  rationale: z.string().optional(),
});
export type GradeReport = z.infer<typeof GradeReport>;

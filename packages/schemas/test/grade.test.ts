import { describe, expect, test } from "bun:test";
import { FsrsGrade, GradeReport } from "@tuitor/schemas";

// GradeReport bounds (plans/08; doc 6 §5). The Grader's output carries the FSRS grade plus
// optional confidence/misconception/rationale. The grade is the one closed enum; confidence is
// a probability and must stay in [0, 1].

describe("GradeReport — grade is the closed FSRS enum", () => {
  for (const fsrsGrade of ["again", "hard", "good", "easy"] as const) {
    test(`${fsrsGrade} parses`, () => {
      expect(GradeReport.parse({ fsrsGrade })).toEqual({ fsrsGrade });
    });
  }

  test("an invalid grade is refused", () => {
    expect(GradeReport.safeParse({ fsrsGrade: "pass" }).success).toBe(false);
  });

  test("a missing grade is refused (it is the one required field)", () => {
    expect(GradeReport.safeParse({ confidence: 0.9 }).success).toBe(false);
  });

  test("FsrsGrade refuses anything outside the four ratings", () => {
    expect(FsrsGrade.safeParse("again").success).toBe(true);
    expect(FsrsGrade.safeParse("AGAIN").success).toBe(false);
    expect(FsrsGrade.safeParse("").success).toBe(false);
  });
});

describe("GradeReport — confidence is a probability in [0, 1]", () => {
  test("the boundaries 0 and 1 are accepted", () => {
    expect(GradeReport.safeParse({ fsrsGrade: "good", confidence: 0 }).success).toBe(true);
    expect(GradeReport.safeParse({ fsrsGrade: "good", confidence: 1 }).success).toBe(true);
  });

  test("just below 0 and just above 1 are refused", () => {
    expect(GradeReport.safeParse({ fsrsGrade: "good", confidence: -0.0001 }).success).toBe(false);
    expect(GradeReport.safeParse({ fsrsGrade: "good", confidence: 1.0001 }).success).toBe(false);
  });

  test("confidence is optional — the below-threshold defer path carries none", () => {
    expect(GradeReport.safeParse({ fsrsGrade: "good" }).success).toBe(true);
  });
});

describe("GradeReport — the rich fields are retained raw for re-optimization", () => {
  test("misconception and rationale round-trip when present", () => {
    const full = {
      fsrsGrade: "again" as const,
      confidence: 0.4,
      misconception: "borrow_move_confusion",
      rationale: "confused move with borrow",
    };
    expect(GradeReport.parse(full)).toEqual(full);
  });
});

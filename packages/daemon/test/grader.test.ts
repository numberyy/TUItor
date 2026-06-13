import { describe, expect, test } from "bun:test";
import type { AttemptOutcome } from "@tuitor/schemas";
import { gradeFromOutcome } from "../src/fsrs";

// Grade-mapping table (plans/08), exercised row by row at the pure function the Registrar calls.
// FSRS is internally pass/fail: Again = lapse; Hard/Good/Easy = pass with decreasing difficulty.
// No adapter ever assigns Easy automatically — Easy comes only from the learner's explicit
// "too easy" action. Latency never affects the grade in v0.x.

describe("Deterministic adapter — hint-capped (plans/08 table)", () => {
  test("correct, no hints → Good", () => {
    expect(gradeFromOutcome({ adapter: "deterministic", correct: true }, 0)).toBe("good");
  });

  test("correct, any hint taken → Hard (the hint cap)", () => {
    expect(gradeFromOutcome({ adapter: "deterministic", correct: true }, 1)).toBe("hard");
    expect(gradeFromOutcome({ adapter: "deterministic", correct: true }, 3)).toBe("hard");
  });

  test("wrong → Again", () => {
    expect(gradeFromOutcome({ adapter: "deterministic", correct: false }, 0)).toBe("again");
  });

  test("wrong stays Again even with no hints (correctness dominates)", () => {
    expect(gradeFromOutcome({ adapter: "deterministic", correct: false }, 2)).toBe("again");
  });

  test("the deterministic adapter never assigns Easy automatically (the ration)", () => {
    // Every deterministic outcome maps to one of again/hard/good — never easy.
    for (const correct of [true, false]) {
      for (const hints of [0, 1, 2, 3]) {
        const g = gradeFromOutcome({ adapter: "deterministic", correct }, hints);
        expect(g).not.toBe("easy");
      }
    }
  });
});

describe("Self-asserted adapter — two buttons + easy tap (plans/08 table)", () => {
  test("'Missed it' → Again", () => {
    expect(gradeFromOutcome({ adapter: "self_asserted", selfGrade: "again" }, 0)).toBe("again");
  });

  test("'Got it' → Good", () => {
    expect(gradeFromOutcome({ adapter: "self_asserted", selfGrade: "good" }, 0)).toBe("good");
  });

  test("the 'too easy' tap → Easy (the only source of automatic-free Easy)", () => {
    expect(gradeFromOutcome({ adapter: "self_asserted", selfGrade: "easy" }, 0)).toBe("easy");
  });

  test("a self-grade passes through verbatim, ignoring hints used", () => {
    // Self-assertion is the learner's own verdict; the hint cap is a deterministic-only rule.
    expect(gradeFromOutcome({ adapter: "self_asserted", selfGrade: "good" }, 2)).toBe("good");
  });
});

describe("Judged adapter — 3-tier verdict rides the GradeReport (plans/08 table)", () => {
  function judged(fsrsGrade: "again" | "hard" | "good" | "easy"): AttemptOutcome {
    return { adapter: "judged", report: { fsrsGrade } };
  }

  test("misconception/substantively wrong → Again", () => {
    expect(gradeFromOutcome(judged("again"), 0)).toBe("again");
  });

  test("correct with gaps / needed prompting → Hard", () => {
    expect(gradeFromOutcome(judged("hard"), 0)).toBe("hard");
  });

  test("solid → Good", () => {
    expect(gradeFromOutcome(judged("good"), 0)).toBe("good");
  });

  test("the judge's grade is carried directly, not remapped, and hints do not cap it", () => {
    expect(gradeFromOutcome(judged("good"), 3)).toBe("good");
  });
});

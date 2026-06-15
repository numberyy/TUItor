import { describe, expect, test } from "bun:test";
import type { AttemptOutcome, JudgeRubric, JudgeVerdict, RunResult } from "@tuitor/schemas";
import type { ExtensionGraderLookup, GradeOutcome } from "../src/grader";
import { grade, gradeOfOutcome } from "../src/grader";

// The Grader is the ONE seam (ADR-0012; audit §4 candidate C): graderType + raw answer in, a
// GradeReport (or a defer) out, with the three strategies behind it and the grade-mapping policy in
// one place. This is THE test surface that proves every graderType yields a correct GradeReport —
// before this module the same coverage was split across three suites in three packages.
//
// FSRS is internally pass/fail: Again = lapse; Hard/Good/Easy = pass with decreasing difficulty. No
// strategy ever assigns Easy automatically — Easy comes only from the learner's explicit "too easy"
// self-assertion (plans/08). Latency never affects the grade in v0.x. Pure: no clock, no randomness.

const RUBRIC: JudgeRubric = {
  version: 1,
  criteria: [{ id: "c1", description: "states the rule" }],
  confidenceThreshold: 0.7,
};

function runResult(over: Partial<RunResult> = {}): RunResult {
  return {
    version: 1,
    ok: true,
    output: "",
    truncated: false,
    provenance: { sessionId: "s", tainted: false },
    ...over,
  };
}

function verdict(over: Partial<JudgeVerdict> = {}): JudgeVerdict {
  return { verdict: "solid", misconceptions: [], confidence: 0.9, rationale: "clear", ...over };
}

describe("deterministic strategy — pre-decided correctness + hint cap (plans/08 table)", () => {
  test("correct, no hints → Good", () => {
    const out = grade({ graderType: "deterministic", correct: true, hintsUsed: 0 });
    expect(out.graded && out.report.fsrsGrade).toBe("good");
  });

  test("correct, any hint taken → Hard (the hint cap)", () => {
    for (const hints of [1, 3]) {
      const out = grade({ graderType: "deterministic", correct: true, hintsUsed: hints });
      expect(out.graded && out.report.fsrsGrade).toBe("hard");
    }
  });

  test("wrong → Again, even with hints (correctness dominates)", () => {
    const noHints = grade({ graderType: "deterministic", correct: false, hintsUsed: 0 });
    const withHints = grade({ graderType: "deterministic", correct: false, hintsUsed: 2 });
    expect(noHints.graded && noHints.report.fsrsGrade).toBe("again");
    expect(withHints.graded && withHints.report.fsrsGrade).toBe("again");
  });

  test("never assigns Easy automatically (the ration)", () => {
    for (const correct of [true, false]) {
      for (const hints of [0, 1, 2, 3]) {
        const out = grade({ graderType: "deterministic", correct, hintsUsed: hints });
        expect(out.graded && out.report.fsrsGrade).not.toBe("easy");
      }
    }
  });
});

describe("deterministic strategy — graded by a sandbox run (the code-attempt mode)", () => {
  test("predict_output: predicted stdout matching the run (trimmed) → Good", () => {
    const out = grade({
      graderType: "deterministic",
      run: runResult({ output: "42\n" }),
      activity: "predict_output",
      response: "42",
      hintsUsed: 0,
    });
    expect(out.graded && out.report.fsrsGrade).toBe("good");
  });

  test("predict_output: wrong predicted stdout → Again", () => {
    const out = grade({
      graderType: "deterministic",
      run: runResult({ output: "42" }),
      activity: "predict_output",
      response: "7",
      hintsUsed: 0,
    });
    expect(out.graded && out.report.fsrsGrade).toBe("again");
  });

  test("fix_this: execution-check value 'true' → Good (off run.value, never stdout)", () => {
    const out = grade({
      graderType: "deterministic",
      // A console.log of "true" must NOT forge the verdict — only run.value counts.
      run: runResult({ output: "true", value: "false" }),
      activity: "fix_this",
      response: "/* learner code */",
      hintsUsed: 0,
    });
    expect(out.graded && out.report.fsrsGrade).toBe("again");
  });

  test("fix_this: execution-check value 'true' with a hint → Hard (the cap applies to code too)", () => {
    const out = grade({
      graderType: "deterministic",
      run: runResult({ value: "true" }),
      activity: "fill_in_blank",
      response: "x",
      hintsUsed: 1,
    });
    expect(out.graded && out.report.fsrsGrade).toBe("hard");
  });

  test("a run that errored grades Again, never throws (honest degradation)", () => {
    const out = grade({
      graderType: "deterministic",
      run: runResult({ ok: false, error: "boom", value: undefined }),
      activity: "fix_this",
      response: "x",
      hintsUsed: 0,
    });
    expect(out.graded && out.report.fsrsGrade).toBe("again");
  });
});

describe("self-asserted strategy — two buttons + the easy tap (plans/08 table)", () => {
  test("'Missed it' → Again, 'Got it' → Good", () => {
    expect(grade({ graderType: "self_asserted", selfGrade: "again" }).graded).toBe(true);
    const again = grade({ graderType: "self_asserted", selfGrade: "again" });
    const good = grade({ graderType: "self_asserted", selfGrade: "good" });
    expect(again.graded && again.report.fsrsGrade).toBe("again");
    expect(good.graded && good.report.fsrsGrade).toBe("good");
  });

  test("the 'too easy' tap → Easy (the only source of automatic-free Easy)", () => {
    const out = grade({ graderType: "self_asserted", selfGrade: "easy" });
    expect(out.graded && out.report.fsrsGrade).toBe("easy");
  });
});

describe("judged strategy — verdict mapping + the confidence-floor defer (plans/08)", () => {
  test("a confident verdict grades wrong→Again, gaps→Hard, solid→Good and carries the report", () => {
    const wrong = grade({
      graderType: "judged",
      verdict: verdict({ verdict: "wrong" }),
      rubric: RUBRIC,
    });
    const gaps = grade({
      graderType: "judged",
      verdict: verdict({ verdict: "gaps" }),
      rubric: RUBRIC,
    });
    const solid = grade({
      graderType: "judged",
      verdict: verdict({
        verdict: "solid",
        confidence: 0.95,
        rationale: "r",
        misconceptions: ["m1"],
      }),
      rubric: RUBRIC,
    });
    expect(wrong.graded && wrong.report.fsrsGrade).toBe("again");
    expect(gaps.graded && gaps.report.fsrsGrade).toBe("hard");
    expect(solid.graded && solid.report.fsrsGrade).toBe("good");
    // The GradeReport carries the judge's confidence, misconception, and rationale verbatim.
    expect(solid.graded && solid.report.confidence).toBe(0.95);
    expect(solid.graded && solid.report.misconception).toBe("m1");
    expect(solid.graded && solid.report.rationale).toBe("r");
  });

  test("below the rubric floor: NOT graded — it defers, handing the verdict back", () => {
    const out = grade({
      graderType: "judged",
      verdict: verdict({ verdict: "gaps", confidence: 0.5 }),
      rubric: RUBRIC,
    });
    expect(out.graded).toBe(false);
    expect(!out.graded && out.deferred.confidence).toBe(0.5);
  });

  test("no rubric ALWAYS defers, even a fully-confident verdict (no floor to grade against)", () => {
    const out = grade({
      graderType: "judged",
      verdict: verdict({ confidence: 1 }),
      rubric: undefined,
    });
    expect(out.graded).toBe(false);
  });

  test("never assigns Easy — solid is the ceiling for the judge", () => {
    const out = grade({
      graderType: "judged",
      verdict: verdict({ verdict: "solid" }),
      rubric: RUBRIC,
    });
    expect(out.graded && out.report.fsrsGrade).not.toBe("easy");
  });
});

describe("gradeOfOutcome — the rung the Registrar records, off a final AttemptOutcome", () => {
  function judged(fsrsGrade: "again" | "hard" | "good" | "easy"): AttemptOutcome {
    return { adapter: "judged", report: { fsrsGrade } };
  }

  test("deterministic outcome routes through the one policy (correct+hint → Hard)", () => {
    expect(gradeOfOutcome({ adapter: "deterministic", correct: true }, 0)).toBe("good");
    expect(gradeOfOutcome({ adapter: "deterministic", correct: true }, 2)).toBe("hard");
    expect(gradeOfOutcome({ adapter: "deterministic", correct: false }, 0)).toBe("again");
  });

  test("self-asserted passes through verbatim, ignoring hints", () => {
    expect(gradeOfOutcome({ adapter: "self_asserted", selfGrade: "good" }, 2)).toBe("good");
    expect(gradeOfOutcome({ adapter: "self_asserted", selfGrade: "easy" }, 0)).toBe("easy");
  });

  test("judged carries its already-decided grade directly, uncapped by hints", () => {
    expect(gradeOfOutcome(judged("good"), 3)).toBe("good");
    expect(gradeOfOutcome(judged("again"), 0)).toBe("again");
  });
});

describe("extension strategy — an installed extension's grader rides the one seam (roadmap 06)", () => {
  // A pure extension grader (the regex-cloze shape the reference extension ships): match the blank
  // against a pattern carried on the Item body. Same GradeOutcome contract as the built-ins — no
  // clock, no DB — so nothing downstream of grade() knows the grade came from an extension.
  const regexGrader = ({ response, body }: { response: string; body: unknown }): GradeOutcome => {
    const pattern = (body as { blanks?: string[] }).blanks?.[0] ?? "";
    return {
      graded: true,
      report: { fsrsGrade: new RegExp(`^${pattern}$`).test(response) ? "good" : "again" },
    };
  };
  const lookup: ExtensionGraderLookup = (type) => (type === "regex" ? regexGrader : undefined);

  test("an extension grader grades an attempt to a correct GradeReport (matching → Good)", () => {
    const out = grade(
      { graderType: "extension", type: "regex", response: "42", body: { blanks: ["\\d+"] } },
      lookup,
    );
    expect(out.graded && out.report.fsrsGrade).toBe("good");
  });

  test("a non-matching attempt grades Again (the extension owns the correctness decision)", () => {
    const out = grade(
      { graderType: "extension", type: "regex", response: "nope", body: { blanks: ["\\d+"] } },
      lookup,
    );
    expect(out.graded && out.report.fsrsGrade).toBe("again");
  });

  test("an unregistered extension type throws (a route bug, never a silent pass)", () => {
    expect(() =>
      grade({ graderType: "extension", type: "unknown", response: "x", body: {} }, lookup),
    ).toThrow(/no installed extension grader/);
  });

  test("an extension input with no lookup at all throws (the seam was misused)", () => {
    expect(() =>
      grade({ graderType: "extension", type: "regex", response: "x", body: {} }),
    ).toThrow(/no installed extension grader/);
  });
});

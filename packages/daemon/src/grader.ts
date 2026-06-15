import type {
  AttemptOutcome,
  CodeActivity,
  FsrsGrade,
  GradeReport,
  JudgeRubric,
  JudgeVerdict,
  RunResult,
} from "@tuitor/schemas";

// The Grader (CONTEXT: Grader/GradeReport; ADR-0012; realizes audit §4 candidate C). The ONE callable
// that turns a raw answer into a GradeReport, with three strategies behind it — exactly the three
// graderTypes the domain names: deterministic (correctness, optionally decided by running the code in
// the sandbox), self_asserted (the learner's own two-button verdict), and judged (a JudgeVerdict
// graded against its rubric, with the confidence-floor defer). Before this module the same one concept
// was smeared across three packages: fsrs.ts owned the outcome→grade and verdict→grade tables,
// dispatch.ts owned the sandbox run-result→correct decision, and conductor.ts owned the
// confidence-floor defer + verdict→GradeReport assembly. "How is an attempt graded" now has a single
// answer and a single test surface.
//
// The grade-mapping POLICY lives here and nowhere else: the deterministic hint cap (any hint taken
// caps a correct answer at Hard), the judged verdict→rung table (wrong→Again, gaps→Hard, solid→Good),
// and the confidence-floor defer (below the rubric floor the Grader does NOT grade — it hands the
// verdict back as notes for the learner to self-grade, because a guessing judge corrupts months of
// scheduling, plans/08). No strategy ever assigns Easy automatically — Easy comes only from the
// learner's explicit "too easy" self-assertion (plans/08).
//
// The Grader is PURE: no clock, no randomness, no DB. The deterministic strategy grades on a RunResult
// its caller already produced in the sandbox (the sandbox run is the daemon's one impure tail — it
// stays at the dispatch precompute seam, not inside the Grader). The judged strategy is fed a parsed
// JudgeVerdict; parsing the raw model output is the JudgePort's job (judge-port.ts). What comes back is
// a GradeReport ready to ride the ordinary `attempted` Signal through the Registrar — nobody bypasses
// the Registrar's one-transaction record, the Grader only decides the grade.

// The judged verdict→rung table (plans/08; prerequisites §3): wrong → Again, gaps → Hard, solid → Good.
const VERDICT_GRADE: Record<JudgeVerdict["verdict"], FsrsGrade> = {
  wrong: "again",
  gaps: "hard",
  solid: "good",
};

// The deterministic correctness→rung mapping with the hint cap (plans/08 table): wrong → Again; correct
// with no hints → Good; correct after any hint → Hard. The hint cap is deterministic-only — a learner
// who needed a nudge has not earned the long interval Good buys. Never Easy.
function gradeFromCorrect(correct: boolean, hintsUsed: number): FsrsGrade {
  if (!correct) return "again";
  return hintsUsed > 0 ? "hard" : "good";
}

// One graded attempt's input, discriminated on graderType. Each strategy carries exactly the raw it
// needs: the deterministic strategy a sandbox RunResult (+ the code activity that says how to read it)
// or a plain pre-decided correctness; the self-asserted strategy the learner's selfGrade; the judged
// strategy a parsed verdict and the rubric its confidence is weighed against.
export type GradeInput =
  | {
      graderType: "deterministic";
      // A code attempt graded by execution: the precomputed sandbox run, the activity that says how to
      // read it (predict_output → stdout match; fix_this/fill_in_blank → execution-check value), and the
      // learner's response (their predicted stdout, or their edited source — only predict_output reads it).
      run: RunResult;
      activity: CodeActivity;
      response: string;
      hintsUsed: number;
    }
  | {
      // A non-code deterministic attempt (mcq/flashcard): correctness already decided by the prefab, the
      // Grader only applies the hint cap. Keeps the one grade-mapping policy in one module even for the
      // attempts the renderer pre-decides.
      graderType: "deterministic";
      correct: boolean;
      hintsUsed: number;
    }
  | { graderType: "self_asserted"; selfGrade: FsrsGrade }
  | { graderType: "judged"; verdict: JudgeVerdict; rubric: JudgeRubric | undefined }
  | {
      // An installed-extension grader (roadmap 06 "The installed rung"). `type` is the extension's
      // graderType variant id (e.g. "regex") — a graderType no built-in strategy handles — and routes
      // to the extension's pure callable, which reads the learner's `response` against the Item `body`.
      // The extension grader returns the SAME GradeOutcome contract the built-ins do, so the daemon's
      // record path downstream is unchanged. The extension callables are supplied to grade() as the
      // second argument (the loader's in-memory map); a graderType with no registered grader is a
      // programming error (the route validated the graderType before calling), surfaced not swallowed.
      graderType: "extension";
      type: string;
      response: string;
      body: unknown;
    };

// The extension-grader lookup grade() consults for the `extension` variant: an extension's pure
// callable keyed by its graderType id. Supplied by the loader's in-memory table (ExtensionRegistry).
// PURE callables only — no clock, no DB — exactly the contract the built-in strategies honor, validated
// at install. Absent (or no match) for an `extension` input is a programming error, never a silent pass.
export type ExtensionGraderLookup = (
  type: string,
) => ((input: { response: string; body: unknown }) => GradeOutcome) | undefined;

// What the Grader returns. A graded attempt carries the GradeReport ready for the Registrar. A judged
// attempt below the confidence floor (or with no rubric to grade against) is NOT graded — it `defer`s,
// handing the verdict's text back so the caller can show it beside the learner's self-grade. Only the
// judged strategy ever defers; deterministic and self-asserted always grade.
export type GradeOutcome =
  | { graded: true; report: GradeReport }
  | { graded: false; deferred: JudgeVerdict };

// Decide whether the run counts as correct (the run-result→correct decision that lived inline in
// dispatch.gradeCodeAttempt). predict_output: the learner's predicted stdout matches the actual run's
// stdout (trimmed — a trailing newline is not a wrong answer). fix_this/fill_in_blank: the
// execution-check's final VALUE is "true" (read off run.value, never stdout, so a console.log line
// cannot forge the verdict). A run that errored grades wrong, never throws (honest degradation — a
// broken exercise is not a pass).
function codeCorrect(run: RunResult, activity: CodeActivity, response: string): boolean {
  if (activity === "predict_output") {
    return run.ok && run.output.trim() === response.trim();
  }
  return run.ok && run.value === "true";
}

// Map a recorded AttemptOutcome to its rung. This is the seam the Registrar's one-transaction record
// calls: by the time an `attempted` Signal reaches record(), the outcome is already in its final
// adapter shape (a judged Signal carries the full GradeReport the judged strategy produced upstream —
// the confidence-floor defer already ran in the judge/Conductor path that built the Signal). So this
// reads the judged grade straight off the report and runs the deterministic/self-asserted policy
// through the one `grade()` callable — the same grade-mapping table, never a second copy. Pure.
export function gradeOfOutcome(outcome: AttemptOutcome, hintsUsed: number): FsrsGrade {
  switch (outcome.adapter) {
    case "deterministic":
      return gradedReport(
        grade({ graderType: "deterministic", correct: outcome.correct, hintsUsed }),
      ).fsrsGrade;
    case "self_asserted":
      return gradedReport(grade({ graderType: "self_asserted", selfGrade: outcome.selfGrade }))
        .fsrsGrade;
    case "judged":
      return outcome.report.fsrsGrade;
  }
}

// Read the GradeReport off a GradeOutcome that the caller knows is graded (the deterministic and
// self-asserted strategies never defer — only judged does). A defer here is a programming error (the
// wrong strategy was called), surfaced rather than silently swallowed.
function gradedReport(outcome: GradeOutcome): GradeReport {
  if (!outcome.graded) throw new Error("grader: expected a graded outcome, got a defer");
  return outcome.report;
}

// The single callable. graderType + raw answer in, GradeOutcome out — the seam ADR-0012 names. An
// installed extension's grader rides the SAME seam: an `extension` input routes through `graders` (the
// loader's in-memory lookup) to the extension's pure callable, which returns the same GradeOutcome the
// built-in strategies do — so nothing downstream of the Grader knows or cares the grade came from an
// extension. The lookup is undefined for every built-in call (the three core strategies never need it).
export function grade(input: GradeInput, graders?: ExtensionGraderLookup): GradeOutcome {
  switch (input.graderType) {
    case "deterministic": {
      const correct =
        "run" in input ? codeCorrect(input.run, input.activity, input.response) : input.correct;
      return { graded: true, report: { fsrsGrade: gradeFromCorrect(correct, input.hintsUsed) } };
    }
    case "self_asserted":
      return { graded: true, report: { fsrsGrade: input.selfGrade } };
    case "judged": {
      // Defer to the learner when there is no rubric to grade against (a rubric-less Item ALWAYS defers —
      // even a confident verdict, since there is no floor it was authored against) or when the judge's
      // confidence fell below the rubric's floor. A guessing judge corrupts scheduling, so the floor is
      // load-bearing (plans/08): below it, the learner decides.
      if (!input.rubric || input.verdict.confidence < input.rubric.confidenceThreshold) {
        return { graded: false, deferred: input.verdict };
      }
      return {
        graded: true,
        report: {
          fsrsGrade: VERDICT_GRADE[input.verdict.verdict],
          confidence: input.verdict.confidence,
          misconception: input.verdict.misconceptions[0],
          rationale: input.verdict.rationale,
        },
      };
    }
    case "extension": {
      // Route to the installed extension's pure callable. No registered grader for the type means the
      // route called grade() with an extension graderType the loader never registered — a programming
      // bug (the route is meant to validate the graderType first), surfaced rather than silently passed.
      const fn = graders?.(input.type);
      if (!fn) {
        throw new Error(`grader: no installed extension grader for type "${input.type}"`);
      }
      return fn({ response: input.response, body: input.body });
    }
  }
}

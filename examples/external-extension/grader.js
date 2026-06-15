// A regex cloze Grader (graderType "regex"), contributed by an extension built outside the TUItor
// repo. It grades a cloze attempt by matching the learner's `response` against the pattern carried on
// the Item body's first blank. PURE — no clock, no I/O — exactly the contract the built-in graders
// honour; validated at install. Returns the same GradeOutcome the built-ins do, so nothing downstream
// of the Grader knows the grade came from an extension.
//
// fsrsGrade: "good" on a clean match, "again" on a miss. Never "easy" automatically — that is reserved
// for the learner's explicit "too easy" self-assertion.
export const regexGrader = ({ response, body }) => {
  const pattern = (body && body.blanks && body.blanks[0]) || "";
  let ok = false;
  try {
    ok = new RegExp(`^${pattern}$`).test(response);
  } catch {
    ok = false; // a malformed pattern grades a miss, never throws (a broken exercise is not a pass)
  }
  return { graded: true, report: { fsrsGrade: ok ? "good" : "again" } };
};

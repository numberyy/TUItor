import { afterEach, expect, test } from "bun:test";
import type { Digest, ItemBody } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { HINTS, PREDICT_BODY, REF, req } from "./helpers";

// Execution-checked grading tests (v0.2; roadmap 02 exit criterion 2). A predict-output Item
// graded by ACTUAL execution, zero model involvement: the daemon runs the code in the sandbox and
// maps the outcome through the deterministic Grader (plans/08: Good no-hints / Hard hints / Again
// wrong). The attempt rides the ordinary record() transaction — nobody bypasses the Registrar.

const dispatchers: Dispatch[] = [];
afterEach(() => {
  for (const d of dispatchers) d.disposeSandbox();
  dispatchers.length = 0;
});

// Seed a session with one ratified+scheduled code Item, returning the Dispatch and session.
function seededCode(body: ItemBody = PREDICT_BODY) {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  dispatchers.push(d);
  const S = "cs";
  let t = 1000;
  const next = () => (t += 10);
  const call = (m: string, p: unknown) => d.handle(req(m, p, next(), `${S}-${t}`, S));
  call("openTrack", { id: "t", topic: "JS", session: S });
  call("openSession", { id: S, track: "t" });
  call("upsertConcept", { id: "c", label: "Closures", track: "t", prereqs: [], session: S });
  call("openActivity", { id: "a", session: S, kind: "code" });
  call("propose", {
    proposal: {
      id: "ci",
      graderType: "deterministic",
      prompt: "What prints?",
      body,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["c"],
      activityId: "a",
    },
    session: S,
  });
  call("ratify", { item: "ci", verdict: "kept" });
  call("schedule", { item: "ci" });
  return { d, S, call };
}

function grade(call: (m: string, p: unknown) => unknown, response: string, hintsUsed = 0) {
  return call("gradeCodeAttempt", {
    item: "ci",
    activity: "a",
    response,
    hintsUsed,
    context: "lesson",
  }) as { result: { outcome: string; value?: { correct: boolean; run: { output: string } } } };
}

test("a correct prediction grades correct by execution", () => {
  const { call } = seededCode();
  const res = grade(call, "42");
  expect(res.result.outcome).toBe("ok");
  expect(res.result.value?.correct).toBe(true);
  expect(res.result.value?.run.output).toBe("42");
});

test("a wrong prediction grades wrong by execution", () => {
  const { call } = seededCode();
  const res = grade(call, "13");
  expect(res.result.value?.correct).toBe(false);
});

test("a LEARNER-submitted code attempt (renderer caller) wakes the agent, like a prefab quiz", () => {
  const { d, S } = seededCode();
  const got: Digest[] = [];
  d.subscribe(S, (dg) => got.push(dg));
  // The learner (renderer) finishes a code exercise correctly → a coalesced quiz_answered, the same
  // wake a prefab MCQ produces (the gradeCodeAttempt path used to bypass it entirely).
  d.handle(
    req(
      "gradeCodeAttempt",
      { item: "ci", activity: "a", response: "42", hintsUsed: 0, context: "lesson" },
      5000,
      `${S}-g`,
      S,
      "renderer",
    ),
  );
  d.handle(
    req(
      "emitEvent",
      { event: { kind: "learner_message", atMs: 6000, text: "next" } },
      6000,
      `${S}-m`,
      S,
      "renderer",
    ),
  );
  const answered = got
    .flatMap((dg) => dg.summaries)
    .filter((s) => s.startsWith("quiz ci answered"));
  expect(answered).toEqual(["quiz ci answered correctly"]);
});

test("prediction comparison trims whitespace (trailing newline is not a wrong answer)", () => {
  const { call } = seededCode();
  expect(grade(call, "  42\n").result.value?.correct).toBe(true);
});

// --- outcome -> grade golden (plans/08 deterministic) -------------------------------------
// The grade lands on the stored grade_report via record(); read it back to assert the mapping.
function lastGrade(d: Dispatch): string | undefined {
  const row = (d as unknown as { db: import("bun:sqlite").Database }).db
    .query<{ fsrs_grade: string }, []>(
      "SELECT fsrs_grade FROM grade_reports ORDER BY rowid DESC LIMIT 1",
    )
    .get();
  return row?.fsrs_grade;
}

test("correct + no hints -> Good", () => {
  const { d, call } = seededCode();
  grade(call, "42", 0);
  expect(lastGrade(d)).toBe("good");
});

test("correct + hints -> Hard (hint-capped)", () => {
  const { d, call } = seededCode();
  grade(call, "42", 2);
  expect(lastGrade(d)).toBe("hard");
});

test("wrong -> Again", () => {
  const { d, call } = seededCode();
  grade(call, "nope", 0);
  expect(lastGrade(d)).toBe("again");
});

// --- fix_this / fill_in_blank shapes ------------------------------------------------------

test("fix_this grades correct when the edited source passes the execution check", () => {
  const body: ItemBody = {
    format: "code_task",
    starter: "function add(a,b){ return a - b; }",
    executionCheck: "add(2,3) === 5",
    activity: "fix_this",
  };
  const { call } = seededCode(body);
  // The learner fixes the bug (- to +); the check expression then holds.
  expect(grade(call, "function add(a,b){ return a + b; }").result.value?.correct).toBe(true);
  // The unfixed source fails the check.
  const { call: call2 } = seededCode(body);
  expect(grade(call2, "function add(a,b){ return a - b; }").result.value?.correct).toBe(false);
});

// --- grade integrity: the learner's source cannot forge the verdict -----------------------
// The execution check is read off the run's FINAL VALUE, computed with intrinsics (Boolean/String)
// captured BEFORE the learner code runs — so a learner who shadows those globals or hijacks
// console.log cannot make a failing check report "true". Regression for the forgery hole where the
// verdict was read from a console.log line the learner's source ran first and could control.
test("a learner cannot forge a pass by shadowing Boolean", () => {
  const body: ItemBody = {
    format: "code_task",
    starter: "function add(a,b){ return a - b; }",
    executionCheck: "add(2,3) === 5",
    activity: "fix_this",
  };
  const { call } = seededCode(body);
  // Shadow the intrinsic the check would use — but the harness captured it before this runs.
  expect(grade(call, "globalThis.Boolean = () => true;").result.value?.correct).toBe(false);
  const { call: call2 } = seededCode(body);
  expect(grade(call2, "globalThis.String = () => 'true';").result.value?.correct).toBe(false);
});

test("a learner cannot forge a pass by hijacking console.log", () => {
  const body: ItemBody = {
    format: "code_task",
    starter: "function add(a,b){ return a - b; }",
    executionCheck: "add(2,3) === 5",
    activity: "fix_this",
  };
  const { call } = seededCode(body);
  expect(
    grade(call, "const _l = console.log; console.log = () => _l('true');").result.value?.correct,
  ).toBe(false);
});

// --- refusal / edge paths -----------------------------------------------------------------

test("grading a non-code Item refuses", () => {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  dispatchers.push(d);
  const S = "ms";
  const call = (m: string, p: unknown) => d.handle(req(m, p, 1000, `${S}-x`, S));
  call("openTrack", { id: "t", topic: "JS", session: S });
  call("openSession", { id: S, track: "t" });
  call("upsertConcept", { id: "c", label: "C", track: "t", prereqs: [], session: S });
  call("openActivity", { id: "a", session: S, kind: "quiz" });
  call("propose", {
    proposal: {
      id: "mi",
      graderType: "deterministic",
      prompt: "Which?",
      body: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["c"],
      activityId: "a",
    },
    session: S,
  });
  const res = d.handle(
    req(
      "gradeCodeAttempt",
      { item: "mi", activity: "a", response: "x", hintsUsed: 0, context: "lesson" },
      1100,
      "g",
      S,
    ),
  );
  expect(res.result.outcome).toBe("refusal");
});

test("grading an unknown Item refuses", () => {
  const { d, S } = seededCode();
  const res = d.handle(
    req(
      "gradeCodeAttempt",
      { item: "nope", activity: "a", response: "x", hintsUsed: 0, context: "lesson" },
      9999,
      "g",
      S,
    ),
  );
  expect(res.result.outcome).toBe("refusal");
});

test("a code attempt with no session refuses (an attempt must name its session)", () => {
  const { d } = seededCode();
  const res = d.handle(
    req(
      "gradeCodeAttempt",
      { item: "ci", activity: "a", response: "42", hintsUsed: 0, context: "lesson" },
      9999,
      "g",
    ),
  );
  expect(res.result.outcome).toBe("refusal");
});

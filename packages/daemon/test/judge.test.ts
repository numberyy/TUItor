import { describe, expect, test } from "bun:test";
import type { JudgeRubric, JudgeVerdict } from "@tuitor/schemas";
import { grade } from "../src/index";
import { harness, judgedAttempt, RUBRIC, seedScheduled } from "./conductor-helpers";

// The daemon-side judge drain (v0.2; prerequisites §3, plans/08). The Conductor owns the queue: a
// judged explain-back enqueues on submit (offline review) or via the live path, the connected judge
// drains it through judgeNext/judgeSubmit, and below the rubric's confidence floor (or with no
// rubric) it defers to the learner self-grade. Every named rule has a named test, each verified to
// go red when the behavior is broken (grade mapping, defer threshold, transactional delete, the
// nothing-grades-twice invariant). Zero tokens — the verdicts are supplied directly (the model is
// the ScriptedJudge's job, exercised separately).

function verdict(over: Partial<JudgeVerdict> = {}): JudgeVerdict {
  return {
    verdict: "solid",
    misconceptions: [],
    confidence: 0.9,
    rationale: "clear and complete",
    ...over,
  };
}

// Enqueue one judged explain-back by driving an offline review submit (the v0.1 defer path), and
// return the queue-row id the judge grades by.
function enqueueViaReview(
  h: ReturnType<typeof harness>,
  id: string,
  response: string,
  rubric = RUBRIC,
): number {
  seedScheduled(h.reg, id, `c-${id}`, { graderType: "judged", rubric });
  h.conductor.startReview("sess");
  // Walk the queue to the seeded Item (the seeder may have left earlier Items mounted).
  let step = h.conductor.next("sess");
  while (step.ok && !step.value.done && step.value.item !== id) {
    step = h.conductor.next("sess");
  }
  const submitted = h.conductor.submit("sess", judgedAttempt(id, response));
  if (!submitted.ok) throw new Error(`submit failed: ${submitted.refusal.reason}`);
  const row = h.conductor.judgeDeferred("sess").find((d) => d.item === id);
  if (!row) throw new Error("enqueue did not create a deferred row");
  return row.id;
}

describe("the Grader's judged strategy — verdict grade mapping (plans/08)", () => {
  // A rubric whose floor lets a confident verdict grade (so we read the mapped rung off the report).
  const rubric: JudgeRubric = {
    version: 1,
    criteria: [{ id: "c", description: "d" }],
    confidenceThreshold: 0.7,
  };
  function rung(v: JudgeVerdict["verdict"]): string | undefined {
    const out = grade({
      graderType: "judged",
      verdict: { verdict: v, misconceptions: [], confidence: 0.9, rationale: "r" },
      rubric,
    });
    return out.graded ? out.report.fsrsGrade : undefined;
  }
  test("wrong -> Again, gaps -> Hard, solid -> Good", () => {
    expect(rung("wrong")).toBe("again");
    expect(rung("gaps")).toBe("hard");
    expect(rung("solid")).toBe("good");
  });
});

describe("judgeNext — serving the queue", () => {
  test("serves the next judgeable row with its Item, prompt, and rubric", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "my explanation");
    const next = h.conductor.judgeNext();
    expect(next.ok).toBe(true);
    if (!next.ok || next.value === null) throw new Error("expected a request");
    expect(next.value.id).toBe(id);
    expect(next.value.item.id).toBe("e1");
    expect(next.value.response).toBe("my explanation");
    expect(next.value.rubric.confidenceThreshold).toBe(0.7);
  });

  test("an empty queue returns null (the judge polls and parks), never a Refusal", () => {
    const h = harness();
    const next = h.conductor.judgeNext();
    expect(next.ok && next.value === null).toBe(true);
  });

  test("a rubric-absent explain-back is NEVER served to the judge (always defers)", () => {
    const h = harness();
    // Enqueue an explain-back whose Item carries no judgeRubric.
    seedScheduled(h.reg, "e1", "c1", { graderType: "judged" });
    h.conductor.startReview("sess");
    let step = h.conductor.next("sess");
    while (step.ok && !step.value.done && step.value.item !== "e1") step = h.conductor.next("sess");
    h.conductor.submit("sess", judgedAttempt("e1", "answer"));
    // The row exists in the queue, but judgeNext skips it — there is nothing for the judge to grade.
    expect(h.conductor.judgeDeferred("sess")).toHaveLength(1);
    const next = h.conductor.judgeNext();
    expect(next.ok && next.value === null).toBe(true);
  });
});

describe("judgeSubmit — grade above the floor", () => {
  test("a confident solid verdict grades Good and deletes the row, in one transaction", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    const dueBefore = h.reg.itemState("e1")?.fsrs?.due;

    const r = h.conductor.judgeSubmit(id, verdict({ verdict: "solid", confidence: 0.9 }));
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("submit refused");
    expect(r.value.graded).toBe(true);
    expect(r.value.grade).toBe("good");
    // The row is gone — graded and removed atomically.
    expect(h.conductor.judgeDeferred("sess")).toHaveLength(0);
    // FSRS rescheduled (a due card graded Good advances).
    expect(h.reg.itemState("e1")?.fsrs?.due).not.toBe(dueBefore);
  });

  test("a confident wrong verdict grades Again", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    const r = h.conductor.judgeSubmit(id, verdict({ verdict: "wrong", confidence: 0.95 }));
    expect(r.ok && r.value.grade).toBe("again");
  });

  test("a confident gaps verdict grades Hard", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    const r = h.conductor.judgeSubmit(id, verdict({ verdict: "gaps", confidence: 0.8 }));
    expect(r.ok && r.value.grade).toBe("hard");
  });
});

describe("judgeSubmit — below the floor defers to the learner", () => {
  test("a low-confidence verdict does NOT grade; the row is kept with the judge's notes", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    const dueBefore = h.reg.itemState("e1")?.fsrs?.due;

    const r = h.conductor.judgeSubmit(
      id,
      verdict({ verdict: "gaps", confidence: 0.5, rationale: "unsure", misconceptions: ["m1"] }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("submit refused");
    expect(r.value.graded).toBe(false);
    expect(r.value.grade).toBeUndefined();
    expect(r.value.notes?.rationale).toBe("unsure");
    expect(r.value.notes?.misconceptions).toEqual(["m1"]);
    // No grade applied: FSRS untouched.
    expect(h.reg.itemState("e1")?.fsrs?.due).toBe(dueBefore);
    // The row is kept (the learner owes the self-grade) and now carries the notes.
    const queue = h.conductor.judgeDeferred("sess");
    expect(queue).toHaveLength(1);
    expect(queue[0]?.notes?.rationale).toBe("unsure");
  });

  test("a deferred row is no longer served to the judge (it belongs to the learner)", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    h.conductor.judgeSubmit(id, verdict({ confidence: 0.3 }));
    const next = h.conductor.judgeNext();
    expect(next.ok && next.value === null).toBe(true);
  });

  test("the judge may not re-grade a row it already deferred (Refusal)", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    h.conductor.judgeSubmit(id, verdict({ confidence: 0.3 }));
    const again = h.conductor.judgeSubmit(id, verdict({ confidence: 0.99 }));
    expect(again.ok).toBe(false);
  });
});

describe("learner self-grade on a deferred row (judgeSelfGrade)", () => {
  test("self-grade records a self_asserted attempt with the judge rationale logged, then deletes", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    h.conductor.judgeSubmit(id, verdict({ confidence: 0.4, rationale: "judge unsure" }));
    const dueBefore = h.reg.itemState("e1")?.fsrs?.due;

    const r = h.conductor.judgeSelfGrade(id, "good");
    expect(r.ok && r.value.graded).toBe(true);
    // The row is deleted exactly once, by the self-grade path.
    expect(h.conductor.judgeDeferred("sess")).toHaveLength(0);
    // The self-grade rescheduled the (due) card.
    expect(h.reg.itemState("e1")?.fsrs?.due).not.toBe(dueBefore);
    // The judge's rationale was logged in a grade_reports row.
    const logged = h.db
      .query<{ raw: string }, [string]>(
        "SELECT raw FROM grade_reports WHERE item_id = ? ORDER BY id DESC",
      )
      .all("e1")
      .map((row) => JSON.parse(row.raw) as { judgeDeferredRationale?: string })
      .find((raw) => raw.judgeDeferredRationale !== undefined);
    expect(logged?.judgeDeferredRationale).toBe("judge unsure");
  });

  test("self-grading a row the judge has NOT deferred is Refused (judge may still grade it)", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    const r = h.conductor.judgeSelfGrade(id, "good");
    expect(r.ok).toBe(false);
  });
});

describe("judge unavailable — the v0.1 defer behavior is unchanged (regression)", () => {
  test("with no judge ever connected, a judged review submit queues and never grades", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    const dueBefore = h.reg.itemState("e1")?.fsrs?.due;
    // No judgeSubmit is ever called (no judge connected). The row simply waits.
    expect(h.conductor.judgeDeferred("sess").find((d) => d.id === id)).toBeDefined();
    expect(h.reg.itemState("e1")?.fsrs?.due).toBe(dueBefore);
  });
});

describe("nothing grades twice — the row is deleted exactly once", () => {
  test("a graded row cannot be graded again (stale judge view is Refused)", () => {
    const h = harness();
    const id = enqueueViaReview(h, "e1", "answer");
    const first = h.conductor.judgeSubmit(id, verdict({ confidence: 0.9 }));
    expect(first.ok && first.value.graded).toBe(true);
    // The same id again: the row is gone, so a second grade is Refused, never a double-schedule.
    const second = h.conductor.judgeSubmit(id, verdict({ confidence: 0.9 }));
    expect(second.ok).toBe(false);
    // Exactly one grade_report from the judged grade exists for this Item.
    const judged = h.db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM grade_reports WHERE item_id = ? AND scheduled = 1",
      )
      .get("e1");
    expect(judged?.n).toBe(1);
  });

  test("a live explain-back enqueues onto the same queue (enqueueJudge)", () => {
    const h = harness();
    seedScheduled(h.reg, "e1", "c1", { graderType: "judged", rubric: RUBRIC });
    const r = h.conductor.enqueueJudge("e1", "sess", "live explanation");
    expect(r.ok && r.value.deferred).toBe(true);
    const next = h.conductor.judgeNext();
    expect(next.ok && next.value?.response).toBe("live explanation");
  });

  test("enqueueJudge refuses a non-judged Item (only explain-backs go to the judge)", () => {
    const h = harness();
    seedScheduled(h.reg, "m1", "c1");
    const r = h.conductor.enqueueJudge("m1", "sess", "x");
    expect(r.ok).toBe(false);
  });
});

import { beforeEach, describe, expect, test } from "bun:test";
import type { ArtifactRef, Item, ItemBody, Signal } from "@tuitor/schemas";
import { type ItemProposal, openDb, Registrar } from "../src/index";

const HINTS: Item["hints"] = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];
const MCQ: ItemBody = { format: "mcq", options: ["a", "b"], answerIndex: 0 };
const REF: ArtifactRef = { artifact: "prefab", name: "quiz", props: {} };

// A controllable injected clock — no ambient Date anywhere (ADR-0010).
function mkClock(start = 1_000_000) {
  let t = start;
  const clock = () => t;
  clock.set = (v: number) => {
    t = v;
  };
  clock.advance = (ms: number) => {
    t += ms;
  };
  return clock;
}

const DAY = 24 * 60 * 60 * 1000;

function setup(start?: number) {
  const clock = mkClock(start);
  const db = openDb(":memory:");
  const reg = new Registrar(db, clock);
  reg.openTrack("trk", "Rust", "sess", false);
  reg.openSession("sess", "trk", false);
  reg.upsertConcept("c1", "Borrowing", "trk", [], "sess", false);
  return { clock, db, reg };
}

function proposeItem(reg: Registrar, id: string, activity: string, extra?: Partial<ItemProposal>) {
  const p: ItemProposal = {
    id,
    graderType: "deterministic",
    prompt: "Which?",
    body: MCQ,
    hints: HINTS,
    artifactRef: REF,
    conceptLinks: ["c1"],
    activityId: activity,
    ...extra,
  };
  return reg.propose(p, "sess", false);
}

function attempt(item: string, activity: string, correct: boolean, hintsUsed = 0): Signal {
  return {
    kind: "attempted",
    item,
    activity,
    response: correct ? "a" : "b",
    outcome: { adapter: "deterministic", correct },
    hintsUsed,
    context: "lesson",
  };
}

describe("Property 1 — no reveal recorded as permitted without a prior attempt", () => {
  test("reveal is Refused before any attempt, then ok after one", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");

    const refused = reg.record({ kind: "revealed", item: "i1", learnerInitiated: true }, "sess");
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.refusal.refused).toBe("reveal");
      expect(refused.refusal.permitted[0]?.method).toBe("hint");
    }

    expect(reg.record(attempt("i1", "a1", false), "sess").ok).toBe(true);
    expect(reg.record({ kind: "revealed", item: "i1", learnerInitiated: true }, "sess").ok).toBe(
      true,
    );
  });

  test("mayReveal gate reads server-side attempt state, not the caller's claim", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    expect(reg.mayReveal("i1").ok).toBe(false);
    reg.record(attempt("i1", "a1", true), "sess");
    expect(reg.mayReveal("i1").ok).toBe(true);
  });

  test("randomized signal sequences never permit reveal before an attempt", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    let attempted = false;
    for (let n = 0; n < 200; n++) {
      const roll = (n * 7 + 3) % 4;
      if (roll === 0) {
        reg.record(attempt("i1", "a1", n % 2 === 0), "sess");
        attempted = true;
      } else if (roll === 1) {
        const lvl = reg.nextHintLevel("i1");
        if (lvl.ok)
          reg.record({ kind: "hint_taken", item: "i1", activity: "a1", level: 1 }, "sess");
      } else {
        const r = reg.record({ kind: "revealed", item: "i1", learnerInitiated: true }, "sess");
        expect(r.ok).toBe(attempted);
      }
    }
  });
});

describe("Property 2 — nothing unratified ever schedules", () => {
  test("scheduling a proposed item is Refused with ratify as the alternative", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const r = reg.schedule("i1");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.permitted[0]?.method).toBe("ratify");
  });

  test("a dropped item stays a proposal and never schedules", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "dropped");
    expect(reg.itemState("i1")?.status).toBe("proposed");
    expect(reg.schedule("i1").ok).toBe(false);
  });

  test("kept then scheduled enters the queue with FSRS state", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "kept");
    const r = reg.schedule("i1");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.status).toBe("scheduled");
      expect(r.value.fsrs).toBeDefined();
    }
  });

  test("randomized lifecycle: only ratified items ever reach scheduled", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    let scheduledCount = 0;
    let expectedScheduled = 0;
    for (let n = 0; n < 60; n++) {
      const id = `it${n}`;
      proposeItem(reg, id, "a1");
      const verdicts = ["kept", "edited", "dropped"] as const;
      const verdict = verdicts[n % 3] as (typeof verdicts)[number];
      const ratifies = n % 5 !== 0;
      // An `edited` verdict needs a full edited Item; the kept path is enough to exercise
      // scheduling, so non-`kept` ratifications keep the stored content.
      if (ratifies) reg.ratify(id, verdict === "edited" ? "kept" : verdict);
      reg.schedule(id);
      const st = reg.itemState(id)?.status;
      const shouldSchedule = ratifies && verdict !== "dropped";
      if (shouldSchedule) expectedScheduled += 1;
      if (st === "scheduled") {
        scheduledCount += 1;
        // Only kept/edited (ratified) items may be scheduled.
        expect(shouldSchedule).toBe(true);
      }
    }
    // Positive assertion: scheduling actually happened. A regression where schedule() silently
    // never advances any item would leave scheduledCount at 0 and must fail this test (the
    // guarded assertion above alone would pass vacuously).
    expect(expectedScheduled).toBeGreaterThan(0);
    expect(scheduledCount).toBe(expectedScheduled);
  });
});

describe("Property 3 — no cycle can enter the Concept graph", () => {
  test("a direct cycle is Refused", () => {
    const { reg } = setup();
    reg.upsertConcept("a", "A", "trk", [], "sess", false);
    reg.upsertConcept("b", "B", "trk", ["a"], "sess", false);
    const r = reg.upsertConcept("a", "A", "trk", ["b"], "sess", false);
    expect(r.ok).toBe(false);
  });

  test("an indirect cycle through a chain is Refused", () => {
    const { reg } = setup();
    reg.upsertConcept("a", "A", "trk", [], "sess", false);
    reg.upsertConcept("b", "B", "trk", ["a"], "sess", false);
    reg.upsertConcept("c", "C", "trk", ["b"], "sess", false);
    const r = reg.upsertConcept("a", "A", "trk", ["c"], "sess", false);
    expect(r.ok).toBe(false);
  });

  test("a self-edge is Refused", () => {
    const { reg } = setup();
    reg.upsertConcept("a", "A", "trk", [], "sess", false);
    expect(reg.upsertConcept("a", "A", "trk", ["a"], "sess", false).ok).toBe(false);
  });

  test("a built chain accepts forward edges and refuses every back-edge into it", () => {
    const { reg } = setup();
    const ids = ["n0", "n1", "n2", "n3", "n4", "n5"];
    for (const id of ids) reg.upsertConcept(id, id, "trk", [], "sess", false);
    // Build the chain n1->n0, n2->n1, ... (each depends on its predecessor): all valid.
    for (let i = 1; i < ids.length; i++) {
      const r = reg.upsertConcept(
        ids[i] as string,
        ids[i] as string,
        "trk",
        [ids[i - 1] as string],
        "sess",
        false,
      );
      expect(r.ok).toBe(true);
    }
    // Any edge from a lower node to a higher one closes a cycle and must be refused.
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const r = reg.upsertConcept(
          ids[i] as string,
          ids[i] as string,
          "trk",
          [ids[j] as string],
          "sess",
          false,
        );
        expect(r.ok).toBe(false);
        // Re-establish the chain edge the refusal left untouched (upsert is all-or-nothing).
        if (i > 0)
          reg.upsertConcept(
            ids[i] as string,
            ids[i] as string,
            "trk",
            [ids[i - 1] as string],
            "sess",
            false,
          );
      }
    }
  });
});

describe("Property 4 — session end leaves zero open Activities", () => {
  test("closeSession closes every open activity", () => {
    const { reg, db } = setup();
    reg.openActivity("a1", "sess", "quiz");
    reg.openActivity("a2", "sess", "flash"); // auto-closes a1
    reg.openActivity("a3", "sess", "code"); // auto-closes a2
    reg.closeSession("sess");
    const open = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM activities WHERE closed_ms IS NULL")
      .get();
    expect(open?.n).toBe(0);
  });

  test("opening a new activity auto-closes the previous one", () => {
    const { reg, db } = setup();
    reg.openActivity("a1", "sess", "quiz");
    reg.openActivity("a2", "sess", "flash");
    const a1 = db
      .query<{ closed_ms: number | null }, [string]>(
        "SELECT closed_ms FROM activities WHERE id = ?",
      )
      .get("a1");
    expect(a1?.closed_ms).not.toBeNull();
  });
});

describe("Property 5 — every review-eligible Item has hints 1-3 at ratify time", () => {
  test("an item cannot be proposed without a full 1-3 ladder", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    expect(() =>
      proposeItem(reg, "i1", "a1", {
        hints: [{ level: 1, text: "only one" }] as unknown as Item["hints"],
      }),
    ).toThrow();
  });

  test("pending proposals surfaced at activity close all carry hints 1-3", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    proposeItem(reg, "i2", "a1");
    const pending = reg.pendingProposals("a1");
    expect(pending.length).toBe(2);
    for (const item of pending) {
      expect([1, 2, 3].every((l) => item.hints.some((h) => h.level === l))).toBe(true);
    }
  });
});

describe("Hint escalation is server-side (ADR-0005)", () => {
  test("levels are delivered strictly in order and exhaust at 3", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const l1 = reg.nextHintLevel("i1");
    const l2 = reg.nextHintLevel("i1");
    const l3 = reg.nextHintLevel("i1");
    const l4 = reg.nextHintLevel("i1");
    expect(l1.ok && l1.value).toBe(1);
    expect(l2.ok && l2.value).toBe(2);
    expect(l3.ok && l3.value).toBe(3);
    expect(l4.ok).toBe(false);
  });
});

describe("Grader / FSRS mapping (plans/08)", () => {
  function schedulable(reg: Registrar, id: string, activity: string) {
    proposeItem(reg, id, activity);
    reg.ratify(id, "kept");
    reg.schedule(id);
  }

  test("deterministic: correct-no-hint=good, correct-hinted=hard, wrong=again", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    schedulable(reg, "good", "a1");
    schedulable(reg, "hard", "a1");
    schedulable(reg, "bad", "a1");
    // Make them due so scheduling actually advances.
    clock.advance(DAY);
    reg.record(attempt("good", "a1", true, 0), "sess");
    reg.record(attempt("hard", "a1", true, 2), "sess");
    reg.record(attempt("bad", "a1", false, 0), "sess");
    const grades = db
      .query<{ item_id: string; fsrs_grade: string }, []>(
        "SELECT item_id, fsrs_grade FROM grade_reports ORDER BY id",
      )
      .all();
    expect(grades.find((g) => g.item_id === "good")?.fsrs_grade).toBe("good");
    expect(grades.find((g) => g.item_id === "hard")?.fsrs_grade).toBe("hard");
    expect(grades.find((g) => g.item_id === "bad")?.fsrs_grade).toBe("again");
  });

  test("self-asserted easy and judged grades pass through unchanged", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    schedulable(reg, "fc", "a1");
    schedulable(reg, "eb", "a1");
    clock.advance(DAY);
    reg.record(
      {
        kind: "attempted",
        item: "fc",
        activity: "a1",
        response: "x",
        outcome: { adapter: "self_asserted", selfGrade: "easy" },
        hintsUsed: 0,
        context: "review",
      },
      "sess",
    );
    reg.record(
      {
        kind: "attempted",
        item: "eb",
        activity: "a1",
        response: "long answer",
        outcome: { adapter: "judged", report: { fsrsGrade: "hard", misconception: "borrow_move" } },
        hintsUsed: 0,
        context: "review",
      },
      "sess",
    );
    const grades = db
      .query<{ item_id: string; fsrs_grade: string; raw: string }, []>(
        "SELECT item_id, fsrs_grade, raw FROM grade_reports ORDER BY id",
      )
      .all();
    expect(grades.find((g) => g.item_id === "fc")?.fsrs_grade).toBe("easy");
    expect(grades.find((g) => g.item_id === "eb")?.fsrs_grade).toBe("hard");
    // Raw GradeReport retained in full alongside the derived grade (plans/08).
    const ebRaw = JSON.parse(grades.find((g) => g.item_id === "eb")?.raw ?? "{}");
    expect(ebRaw.report.misconception).toBe("borrow_move");
  });

  test("a learner-initiated reveal on a due Item reschedules it as Again (plans/08)", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    schedulable(reg, "i1", "a1");
    // A correct first attempt advances the schedule (the fresh card is due now).
    reg.record(attempt("i1", "a1", true), "sess");
    const dueAfterAttempt = reg.itemState("i1")?.fsrs?.due as string;
    // Jump past the due time so the Item is due again, then reveal (post-attempt, learner-initiated).
    clock.set(new Date(dueAfterAttempt).getTime() + DAY);
    const r = reg.record({ kind: "revealed", item: "i1", learnerInitiated: true }, "sess");
    expect(r.ok).toBe(true);
    // The reveal recorded an Again grade and rescheduled the Item as a lapse.
    const last = db
      .query<{ fsrs_grade: string; scheduled: number }, [string]>(
        "SELECT fsrs_grade, scheduled FROM grade_reports WHERE item_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get("i1");
    expect(last?.fsrs_grade).toBe("again");
    expect(last?.scheduled).toBe(1);
    // Lapses are counted by the FSRS state — the reveal advanced the schedule as a failure.
    expect(reg.itemState("i1")?.fsrs?.lapses).toBeGreaterThan(0);
  });

  test("a learner-initiated reveal on a not-yet-due Item logs Again but does not advance", () => {
    const { reg, db } = setup();
    reg.openActivity("a1", "sess", "quiz");
    schedulable(reg, "i1", "a1");
    reg.record(attempt("i1", "a1", true), "sess");
    const dueAfterAttempt = reg.itemState("i1")?.fsrs?.due as string;
    // Reveal while still before the due time (same-day): the grade is logged, schedule frozen.
    const r = reg.record({ kind: "revealed", item: "i1", learnerInitiated: true }, "sess");
    expect(r.ok).toBe(true);
    expect(reg.itemState("i1")?.fsrs?.due).toBe(dueAfterAttempt);
    const last = db
      .query<{ fsrs_grade: string; scheduled: number }, [string]>(
        "SELECT fsrs_grade, scheduled FROM grade_reports WHERE item_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get("i1");
    expect(last?.fsrs_grade).toBe("again");
    expect(last?.scheduled).toBe(0);
  });

  test("scheduling updates only when the item is due (same-day re-attempts don't advance)", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    schedulable(reg, "i1", "a1");
    // First attempt: a new card is due immediately, so this one advances the schedule.
    reg.record(attempt("i1", "a1", true), "sess");
    const dueAfterFirst = reg.itemState("i1")?.fsrs?.due;
    expect(dueAfterFirst).toBeDefined();
    // Re-attempt before the new due time — schedule must not advance (same-day drill).
    reg.record(attempt("i1", "a1", true), "sess");
    expect(reg.itemState("i1")?.fsrs?.due).toBe(dueAfterFirst);
    const sameDay = db
      .query<{ scheduled: number }, [string]>(
        "SELECT scheduled FROM grade_reports WHERE item_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get("i1");
    expect(sameDay?.scheduled).toBe(0);
    // Now jump past the due time and re-attempt — scheduling advances.
    clock.set(new Date(dueAfterFirst as string).getTime() + DAY);
    reg.record(attempt("i1", "a1", true), "sess");
    expect(reg.itemState("i1")?.fsrs?.due).not.toBe(dueAfterFirst);
  });
});

describe("Mastery = coverage × retention (plans/11 §2)", () => {
  function scheduled(reg: Registrar, id: string, activity: string) {
    proposeItem(reg, id, activity);
    reg.ratify(id, "kept");
    reg.schedule(id);
  }

  test("a concept with no evidence is unexplored, never failing", () => {
    const { reg } = setup();
    const m = reg.mastery("c1");
    expect(m.coverage).toBe(0);
    expect(m.retention).toBeUndefined();
    expect(m.mastery).toBeUndefined();
  });

  test("coverage rises with distinct attempted items up to the target", () => {
    const { reg, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    for (const id of ["m1", "m2", "m3"]) scheduled(reg, id, "a1");
    clock.advance(DAY);
    reg.record(attempt("m1", "a1", true), "sess");
    const one = reg.mastery("c1");
    expect(one.coverage).toBeCloseTo(1 / 3, 5);
    reg.record(attempt("m2", "a1", true), "sess");
    reg.record(attempt("m3", "a1", true), "sess");
    const all = reg.mastery("c1");
    expect(all.coverage).toBe(1);
    expect(all.mastery).toBeGreaterThan(0);
  });

  test("retention decays monotonically between reviews", () => {
    const { reg, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    scheduled(reg, "m1", "a1");
    clock.advance(DAY);
    reg.record(attempt("m1", "a1", true), "sess");
    const r0 = reg.mastery("c1", clock());
    clock.advance(10 * DAY);
    const r1 = reg.mastery("c1", clock());
    expect(r1.retention ?? 1).toBeLessThan(r0.retention ?? 0);
  });
});

describe("decayForecast — per-Concept decay prediction (v0.4 exit #3)", () => {
  function scheduled(reg: Registrar, id: string, activity: string) {
    proposeItem(reg, id, activity);
    reg.ratify(id, "kept");
    reg.schedule(id);
  }

  test("a Concept with no attempted evidence is OMITTED, never a fake 0-day drop", () => {
    const { reg } = setup(); // concept c1 exists but nothing scheduled/attempted
    expect(reg.decayForecast("trk")).toEqual([]);
  });

  test("an attempted Concept gets a forecast with sane numbers (retention now, future drop)", () => {
    const { reg, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    scheduled(reg, "m1", "a1");
    clock.advance(DAY);
    reg.record(attempt("m1", "a1", true), "sess");
    const fc = reg.decayForecast("trk", 0.9, clock());
    expect(fc).toHaveLength(1);
    expect(fc[0]?.concept).toBe("c1");
    expect(fc[0]?.retention).toBeGreaterThan(0);
    expect(fc[0]?.retention).toBeLessThanOrEqual(1);
    expect(fc[0]?.stability).toBeGreaterThan(0);
    // Just reviewed-correct, so it has NOT yet slipped below 0.9 — the drop is in the future.
    expect(fc[0]?.dropInDays).toBeGreaterThan(0);
  });

  test("sorted by soonest drop, then concept id ASC as the total tiebreaker (frozen-prefix stable)", () => {
    const { reg, clock } = setup();
    // A second Concept in the same Track. A LOWER id ("c0") on the same drop must sort before "c1".
    reg.upsertConcept("c0", "Lifetimes", "trk", [], "sess", false);
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "x0", "a1", { conceptLinks: ["c0"] });
    reg.ratify("x0", "kept");
    reg.schedule("x0");
    proposeItem(reg, "x1", "a1", { conceptLinks: ["c1"] });
    reg.ratify("x1", "kept");
    reg.schedule("x1");
    clock.advance(DAY);
    // Identical history (same grade at the same tick) ⇒ identical drop ⇒ the concept-id tiebreaker decides.
    reg.record(attempt("x0", "a1", true), "sess");
    reg.record(attempt("x1", "a1", true), "sess");
    const fc = reg.decayForecast("trk", 0.9, clock());
    expect(fc.map((f) => f.concept)).toEqual(["c0", "c1"]);
  });

  test("deterministic: the same daemon state at the same tick yields a byte-identical forecast", () => {
    const { reg, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    scheduled(reg, "m1", "a1");
    clock.advance(DAY);
    reg.record(attempt("m1", "a1", true), "sess");
    const a = reg.decayForecast("trk", 0.9, clock());
    const b = reg.decayForecast("trk", 0.9, clock());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("a Concept already below threshold forecasts a 0-day drop (decayed, not a future drop)", () => {
    const { reg, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    scheduled(reg, "m1", "a1");
    clock.advance(DAY);
    reg.record(attempt("m1", "a1", true), "sess");
    // Long after the review, retention has slipped well below 0.9 — the drop is in the past.
    clock.advance(400 * DAY);
    const fc = reg.decayForecast("trk", 0.9, clock());
    expect(fc[0]?.dropInDays).toBe(0);
  });
});

describe("Taint provenance on text-bearing records (ADR-0020)", () => {
  test("an item born in a tainted session carries that mark; one born in a clean session does not", () => {
    const clock = mkClock();
    const db = openDb(":memory:");
    const reg = new Registrar(db, clock);
    const base: ItemProposal = {
      id: "dirty",
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["c1"],
      activityId: "a1",
    };
    // A tainted session authors "dirty".
    reg.openTrack("trk", "Rust", "sess", true);
    reg.openSession("sess", "trk", true);
    reg.upsertConcept("c1", "Borrowing", "trk", [], "sess", true);
    reg.openActivity("a1", "sess", "quiz");
    reg.propose(base, "sess", true);
    // A SEPARATE clean session authors "clean" — provenance follows the session, so this is the only
    // way to get a clean Item (a tainted=false propose in a TAINTED session is still born tainted, the
    // memory-out guarantee; that path is covered in taint.test.ts).
    reg.openTrack("trk2", "Rust", "clean-sess", false);
    reg.openSession("clean-sess", "trk2", false);
    reg.upsertConcept("c2", "Borrowing", "trk2", [], "clean-sess", false);
    reg.openActivity("a2", "clean-sess", "quiz");
    reg.propose(
      { ...base, id: "clean", conceptLinks: ["c2"], activityId: "a2" },
      "clean-sess",
      false,
    );

    const dirty = reg.provenanceOf("dirty");
    expect(dirty?.tainted).toBe(true);
    expect(dirty?.sessionId).toBe("sess");
    expect(reg.provenanceOf("clean")?.tainted).toBe(false);
    // The item's own carried provenance mirrors the birth-session mark.
    expect(reg.itemState("dirty")?.provenance.tainted).toBe(true);
  });
});

describe("Deletion cascades are real (roadmap/01: forget is a DELETE, not a tombstone)", () => {
  let db: ReturnType<typeof openDb>;
  let reg: Registrar;
  beforeEach(() => {
    const s = setup();
    db = s.db;
    reg = s.reg;
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "kept");
    reg.schedule("i1");
    reg.record(attempt("i1", "a1", true), "sess");
  });

  test("deleting a track cascades to items, attempts, grades, concepts", () => {
    db.query("DELETE FROM tracks WHERE id = ?").run("trk");
    for (const t of ["items", "item_attempts", "grade_reports", "concepts", "sessions"]) {
      const n = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${t}`).get();
      expect(n?.n).toBe(0);
    }
  });
});

describe("openActivity is idempotent and refuses a reused id (no raw UNIQUE error leaks to a caller)", () => {
  test("re-opening the already-open activity is an idempotent ok, never a thrown UNIQUE error", () => {
    const { reg } = setup();
    expect(reg.openActivity("a1", "sess", "quiz").ok).toBe(true);
    // A model (or any caller) that re-issues the same openActivity must be steered, not trapped by a
    // raw SQLite UNIQUE error surfacing as an unrecoverable "internal error" it then retries forever.
    expect(reg.openActivity("a1", "sess", "quiz").ok).toBe(true);
  });

  test("opening a fresh id while one is open closes the first and opens the second", () => {
    const { reg, db } = setup();
    reg.openActivity("a1", "sess", "quiz");
    expect(reg.openActivity("a2", "sess", "quiz").ok).toBe(true);
    const open = db
      .query<{ id: string }, []>("SELECT id FROM activities WHERE closed_ms IS NULL")
      .all();
    expect(open.map((r) => r.id)).toEqual(["a2"]);
  });

  test("reusing a CLOSED activity id is a clean Refusal naming the alternative, not an internal error", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    reg.openActivity("a2", "sess", "quiz"); // closes a1
    const res = reg.openActivity("a1", "sess", "quiz"); // a1 exists but is now closed
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.refusal.refused).toBe("openActivity");
      expect(res.refusal.permitted[0]?.method).toBe("openActivity");
    }
  });
});

describe("Subject tier groups Tracks and exposes sibling Concepts (v0.4; ADR-0022)", () => {
  test("placeTrackInSubject creates the Subject, assigns the Track, and a re-place joins the same one", () => {
    const { reg } = setup(); // opens track "trk"
    expect(reg.placeTrackInSubject("trk", "subject:rust", "Rust").ok).toBe(true);
    expect(reg.subjectOfTrack("trk")).toBe("subject:rust");
    expect(reg.listSubjects()).toEqual([{ id: "subject:rust", label: "Rust" }]);
    // A second Track placed under the same Subject id joins it — no duplicate Subject row.
    reg.openTrack("trk2", "Rust testing", "sess", false);
    expect(reg.placeTrackInSubject("trk2", "subject:rust", "Rust").ok).toBe(true);
    expect(reg.listSubjects()).toHaveLength(1);
  });

  test("siblingTrackConcepts returns the OTHER Tracks' Concepts in the same Subject, with mastery", () => {
    const { reg } = setup(); // track "trk" with concept "c1" (label "Borrowing")
    reg.placeTrackInSubject("trk", "subject:rust", "Rust");
    reg.openTrack("trk2", "Rust testing", "sess", false);
    reg.openSession("sess2", "trk2", false);
    reg.upsertConcept("c2", "Unit tests", "trk2", [], "sess2", false);
    reg.placeTrackInSubject("trk2", "subject:rust", "Rust");
    // From trk2's view the sibling is trk's c1 — its own c2 is excluded.
    const sibs = reg.siblingTrackConcepts("trk2");
    expect(sibs.map((s) => s.concept)).toEqual(["c1"]);
    expect(sibs[0]?.track).toBe("trk");
    expect(sibs[0]?.label).toBe("Borrowing");
    expect(sibs[0]?.mastery).toBeUndefined(); // no attempts yet — surfaced, never a crash
  });

  test("an ungrouped Track has no siblings; placing a non-existent Track refuses", () => {
    const { reg } = setup();
    expect(reg.siblingTrackConcepts("trk")).toEqual([]); // not placed → no Subject → empty
    expect(reg.placeTrackInSubject("ghost", "subject:x", "X").ok).toBe(false);
  });
});

describe("recentStruggles is the episodic-memory read on a returning Track (v0.4b; ADR-0018)", () => {
  test("returns the Items recently graded again/hard, with the prompt, most recent first", () => {
    const { reg, clock } = setup(); // track "trk", concept "c1", session "sess"
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1", { prompt: "Borrow or move?" });
    proposeItem(reg, "i2", "a1", { prompt: "Drop order?" });
    reg.record(attempt("i1", "a1", false), "sess"); // wrong -> again
    clock.advance(1000);
    reg.record(attempt("i2", "a1", true, 1), "sess"); // right with a hint -> hard

    const s = reg.recentStruggles("trk");
    expect(s.map((r) => r.item)).toEqual(["i2", "i1"]); // newest first
    expect(s[0]).toMatchObject({ item: "i2", prompt: "Drop order?", grade: "hard" });
    expect(s[1]).toMatchObject({ item: "i1", prompt: "Borrow or move?", grade: "again" });
  });

  test("good/easy grades are excluded — only struggles surface", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.record(attempt("i1", "a1", true), "sess"); // right, no hint -> good
    expect(reg.recentStruggles("trk")).toEqual([]);
  });

  test("de-dup keeps the latest grade per Item — one row, the most recent struggle grade", () => {
    const { reg, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.record(attempt("i1", "a1", false), "sess"); // again
    clock.advance(1000);
    reg.record(attempt("i1", "a1", true, 1), "sess"); // later: hard (still a struggle, but the latest)
    const s = reg.recentStruggles("trk");
    expect(s).toHaveLength(1); // de-duped to one row, not one per attempt
    expect(s[0]).toMatchObject({ item: "i1", grade: "hard", whenMs: 1_001_000 }); // the latest struggle
  });

  test("an Item the learner recovered (latest grade good) no longer surfaces as a struggle", () => {
    const { reg, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.record(attempt("i1", "a1", false), "sess"); // again — a struggle at first
    clock.advance(1000);
    reg.record(attempt("i1", "a1", true), "sess"); // later: correct, no hint -> good -> recovered
    // The LATEST grade wins: filtering again/hard AFTER the per-Item rank drops the recovered Item,
    // instead of resurfacing it on its stale `again` row (the old pre-GROUP filter kept it).
    expect(reg.recentStruggles("trk")).toEqual([]);
  });

  test("two struggles at the SAME clock tick get a deterministic total order (frozen-prefix stability)", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i_b", "a1", { prompt: "B?" });
    proposeItem(reg, "i_a", "a1", { prompt: "A?" });
    // Both wrong at the SAME tick (no clock.advance) → equal recorded_ms. The injected clock is not
    // unique, so without the item_id tiebreaker the order is unspecified and this block of the frozen
    // prefix could flip between reads (ADR-0011). The tiebreaker fixes it to item_id ASC.
    reg.record(attempt("i_b", "a1", false), "sess");
    reg.record(attempt("i_a", "a1", false), "sess");
    expect(reg.recentStruggles("trk").map((r) => r.item)).toEqual(["i_a", "i_b"]);
  });
});

describe("mostRecentTrack resolves bare resume/model (v0.5)", () => {
  test("returns the GLOBALLY newest-created Track, even when it sits under an older Subject", () => {
    const { reg, clock } = setup(); // "trk" created at the start clock
    reg.placeTrackInSubject("trk", "subject:old", "Old"); // the older Subject
    clock.advance(DAY);
    reg.openTrack("trk-new", "Newer topic", "sess", false); // created LATER
    reg.placeTrackInSubject("trk-new", "subject:new", "New");
    // The newest-CREATED Track wins on a GLOBAL order — the old overview-based pick (first Subject's
    // first Track) would have returned the older "trk" under "Old" and hidden the newer one.
    expect(reg.mostRecentTrack()).toBe("trk-new");
  });

  test("undefined when nothing has been learned yet", () => {
    const reg = new Registrar(openDb(":memory:"), mkClock());
    expect(reg.mostRecentTrack()).toBeUndefined();
  });
});

describe("subjectOverview powers the home dashboard (v0.4; ADR-0022)", () => {
  test("groups Tracks under Subjects with concept count + mastery + due; ungrouped listed apart", () => {
    const { reg } = setup(); // track "trk" with concept "c1", session "sess"
    reg.placeTrackInSubject("trk", "subject:rust", "Rust");
    reg.openTrack("trk3", "Linux basics", "sess", false); // ungrouped
    const o = reg.subjectOverview();
    expect(o.subjects.map((s) => s.label)).toEqual(["Rust"]);
    const rust = o.subjects[0]?.tracks[0];
    expect(rust?.id).toBe("trk");
    expect(rust?.concepts).toBe(1);
    expect(rust?.mastery).toBeUndefined(); // no attempts yet → never a fake 0
    expect(rust?.due).toBe(0);
    expect(o.ungrouped.map((t) => t.id)).toEqual(["trk3"]);
  });
});

describe("conceptGraph + listMisconceptions power the open learner-model screen (D-9; v0.4)", () => {
  function scheduled(reg: Registrar, id: string, activity: string, concept: string) {
    proposeItem(reg, id, activity, { conceptLinks: [concept] });
    reg.ratify(id, "kept");
    reg.schedule(id);
  }

  test("every Concept appears with mastery + decay numbers + prereq ids, in upsertConcept order", () => {
    const { reg, clock } = setup(); // concept c1 "Borrowing" exists
    // A second Concept with c1 as a prerequisite; only c1 gets attempted evidence.
    reg.upsertConcept("c2", "Lifetimes", "trk", ["c1"], "sess", false);
    reg.openActivity("a1", "sess", "quiz");
    scheduled(reg, "i1", "a1", "c1");
    clock.advance(DAY);
    reg.record(attempt("i1", "a1", true), "sess");
    const g = reg.conceptGraph("trk", clock());
    expect(g.map((c) => c.id)).toEqual(["c1", "c2"]); // upsertConcept (rowid) order
    const c1 = g[0];
    expect(c1?.label).toBe("Borrowing");
    expect(c1?.mastery).toBeGreaterThan(0); // attempted → has a number
    expect(c1?.stability).toBeGreaterThan(0);
    expect(c1?.dropInDays).toBeGreaterThan(0); // just reviewed-correct → future drop
    expect(c1?.prereqs).toEqual([]);
    const c2 = g[1];
    expect(c2?.mastery).toBeUndefined(); // no attempts → unexplored, never a fake 0
    expect(c2?.stability).toBeUndefined();
    expect(c2?.dropInDays).toBeUndefined();
    expect(c2?.prereqs).toEqual(["c1"]); // prereq IDS — the CLI re-labels them
  });

  test("deterministic: the same daemon state at the same tick yields a byte-identical graph", () => {
    const { reg, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    scheduled(reg, "i1", "a1", "c1");
    clock.advance(DAY);
    reg.record(attempt("i1", "a1", true), "sess");
    const a = reg.conceptGraph("trk", clock());
    const b = reg.conceptGraph("trk", clock());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("listMisconceptions returns the Track's tags, label ASC, with descriptions", () => {
    const { reg } = setup();
    reg.mintMisconception(
      "trk",
      "borrow-after-move",
      "thinks a moved value is still usable",
      "sess",
      false,
    );
    reg.mintMisconception(
      "trk",
      "alias-vs-copy",
      "confuses a reference with a copy",
      "sess",
      false,
    );
    const m = reg.listMisconceptions("trk");
    expect(m.map((x) => x.label)).toEqual(["alias-vs-copy", "borrow-after-move"]); // label ASC
    expect(m[0]?.description).toBe("confuses a reference with a copy");
  });

  test("an empty Track yields an empty graph and no misconceptions, never a crash", () => {
    const { reg } = setup();
    expect(reg.conceptGraph("ghost")).toEqual([]);
    expect(reg.listMisconceptions("ghost")).toEqual([]);
  });

  test("mintMisconception slugs the agent's label and reports created (bug H4)", () => {
    const { reg } = setup();
    // A typed prose label normalizes to a stable tag (spaces/punctuation → one separator), never stored raw.
    const first = reg.mintMisconception("trk", "Borrow vs Move!", "conflated", "sess", false);
    expect(first).toEqual({ track: "trk", tag: "borrow_vs_move", created: true });
    // A re-mint of the same idea resolves to the same tag and is idempotent (created:false).
    const again = reg.mintMisconception("trk", "borrow   vs   move", "updated", "sess", false);
    expect(again).toEqual({ track: "trk", tag: "borrow_vs_move", created: false });
    // Exactly one tag exists in the vocabulary — the typo did not fork it.
    expect(reg.listMisconceptions("trk").map((x) => x.label)).toEqual(["borrow_vs_move"]);
    // An already-canonical tag (with dashes) is a fixed point — minted exactly as given.
    expect(reg.mintMisconception("trk", "alias-vs-copy", "x", "sess", false).tag).toBe(
      "alias-vs-copy",
    );
  });
});

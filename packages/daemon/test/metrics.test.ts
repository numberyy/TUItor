import { describe, expect, test } from "bun:test";
import {
  type ArtifactRef,
  type Item,
  type ItemBody,
  METRICS_MIN_ATTEMPTS,
  type Signal,
} from "@tuitor/schemas";
import { openDb, Registrar } from "../src/index";
import { offloadingMetrics, retentionTrend } from "../src/metrics";

// Offloading-health metrics (v0.2; roadmap 02 §5, doc 8/D-9). Synthesized attempt/hint/reveal
// histories -> exact numbers; the attempt floor; window edges; track scoping. The metrics are a
// pure read over the Registrar's tables — every assertion is an exact number, so each goes red if
// the derivation drifts.

const HINTS: Item["hints"] = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];
const MCQ: ItemBody = { format: "mcq", options: ["a", "b"], answerIndex: 0 };
const REF: ArtifactRef = { artifact: "prefab", name: "quiz", props: {} };

function mkClock(start = 1_000_000) {
  let t = start;
  const clock = () => t;
  clock.set = (ms: number) => {
    t = ms;
  };
  clock.advance = (ms: number) => {
    t += ms;
  };
  return clock;
}

function setup() {
  const clock = mkClock();
  const db = openDb(":memory:");
  const reg = new Registrar(db, clock);
  reg.openTrack("trk", "Rust", "sess", false);
  reg.openSession("sess", "trk", false);
  reg.upsertConcept("c1", "Borrowing", "trk", [], "sess", false);
  reg.openActivity("a1", "sess", "quiz");
  return { clock, db, reg };
}

function proposeItem(reg: Registrar, id: string, concept = "c1") {
  return reg.propose(
    {
      id,
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: [concept],
      activityId: "a1",
    },
    "sess",
    false,
  );
}

function attempt(item: string, correct: boolean, hintsUsed = 0): Signal {
  return {
    kind: "attempted",
    item,
    activity: "a1",
    response: correct ? "a" : "b",
    outcome: { adapter: "deterministic", correct },
    hintsUsed,
    context: "lesson",
  };
}

// A taught Item: proposed, ratified, and scheduled (so it is FSRS-backed) — the shape retentionTrend
// counts once it has also been attempted.
function teach(reg: Registrar, id: string, concept = "c1") {
  proposeItem(reg, id, concept);
  reg.ratify(id, "kept");
  reg.schedule(id);
}

describe("offloadingMetrics — exact numbers over synthesized histories", () => {
  test("below the attempt floor every rate is undefined, attempts counted honestly", () => {
    const { reg, db, clock } = setup();
    proposeItem(reg, "i1");
    // Two attempts — under the floor (5).
    reg.record(attempt("i1", true), "sess");
    reg.record(attempt("i1", false), "sess");
    const m = offloadingMetrics(db, clock(), null, null);
    expect(m.attempts).toBe(2);
    expect(m.immediateRevealRate).toBeUndefined();
    expect(m.meanHintDepth).toBeUndefined();
    expect(m.unassistedSuccessRatio).toBeUndefined();
  });

  test("at the floor rates compute to exact ratios", () => {
    const { reg, db, clock } = setup();
    // Five distinct Items, five attempts: 3 correct-no-hint, 1 correct-with-hint, 1 wrong. Plus a
    // learner-initiated reveal on one (a 6th grade_report row that is a reveal, not an attempt).
    for (let i = 1; i <= 5; i++) proposeItem(reg, `i${i}`);
    reg.record(attempt("i1", true), "sess"); // unassisted correct
    reg.record(attempt("i2", true), "sess"); // unassisted correct
    reg.record(attempt("i3", true), "sess"); // unassisted correct
    // i4: take a hint (server-side escalation), then a correct attempt — correct-with-hint.
    reg.nextHintLevel("i4");
    reg.record(attempt("i4", true, 1), "sess");
    reg.record(attempt("i5", false), "sess"); // wrong
    // A learner-initiated reveal on i5 (requires the prior attempt — satisfied above).
    reg.record({ kind: "revealed", item: "i5", learnerInitiated: true }, "sess");

    const m = offloadingMetrics(db, clock(), null, null);
    expect(m.attempts).toBe(5);
    // 1 reveal / 5 attempts.
    expect(m.immediateRevealRate).toBeCloseTo(0.2, 10);
    // hint depth sum: only i4 has hint_state (max_level 1); others 0. 1 / 5 attempts.
    expect(m.meanHintDepth).toBeCloseTo(0.2, 10);
    // unassisted correct (correct AND no hint state): i1,i2,i3 = 3 / 5.
    expect(m.unassistedSuccessRatio).toBeCloseTo(0.6, 10);
  });

  test("meanHintDepth is the mean max hint level per DISTINCT attempted Item, not per attempt", () => {
    const { reg, db, clock } = setup();
    for (let i = 1; i <= 5; i++) proposeItem(reg, `i${i}`);
    // i1 reaches hint level 3; i2 reaches level 2; the rest none. Multiple attempts on i1 do not
    // multiply its hint depth (the read is per-Item hint_state) NOR inflate the divisor — the mean
    // is over distinct attempted Items {i1,i2,i3,i4}, so a repeated Item never skews it (finding).
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i2");
    reg.nextHintLevel("i2");
    reg.record(attempt("i1", false, 3), "sess");
    reg.record(attempt("i1", true, 3), "sess");
    reg.record(attempt("i2", true, 2), "sess");
    reg.record(attempt("i3", true), "sess");
    reg.record(attempt("i4", true), "sess");
    const m = offloadingMetrics(db, clock(), null, null);
    expect(m.attempts).toBe(5); // 5 attempts (i1 twice), but 4 distinct Items
    // hint sum = 3 (i1) + 2 (i2) = 5, over 4 distinct attempted Items = 1.25.
    expect(m.meanHintDepth).toBeCloseTo(1.25, 10);
  });

  test("one Item attempted 5x at hint level 3 reads mean depth 3, not 0.6 (per-Item, not per-attempt)", () => {
    const { reg, db, clock } = setup();
    proposeItem(reg, "i1");
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1"); // i1 reaches hint level 3
    for (let n = 0; n < 5; n++) reg.record(attempt("i1", true, 3), "sess");
    const m = offloadingMetrics(db, clock(), null, null);
    expect(m.attempts).toBe(5); // 5 attempts, all on the one Item
    // hint sum = 3 (i1), over 1 distinct attempted Item = 3. Dividing by attempts would give 0.6.
    expect(m.meanHintDepth).toBeCloseTo(3, 10);
  });

  test("MIN_ATTEMPTS boundary: exactly the floor reports, one under does not", () => {
    const { reg, db, clock } = setup();
    for (let i = 1; i <= METRICS_MIN_ATTEMPTS; i++) {
      proposeItem(reg, `i${i}`);
      reg.record(attempt(`i${i}`, true), "sess");
    }
    expect(offloadingMetrics(db, clock(), null, null).unassistedSuccessRatio).toBeDefined();
    // Drop one attempt out of the window (a future fromMs above the last attempt) -> below floor.
    const m = offloadingMetrics(db, clock() + 1, clock() + 1, null);
    expect(m.attempts).toBe(0);
    expect(m.unassistedSuccessRatio).toBeUndefined();
  });
});

describe("offloadingMetrics — window edges", () => {
  test("fromMs/toMs are inclusive bounds on the attempt time", () => {
    const { reg, db, clock } = setup();
    for (let i = 1; i <= 6; i++) proposeItem(reg, `i${i}`);
    // Attempts at t=1000,2000,...,6000 (clock set per attempt).
    for (let i = 1; i <= 6; i++) {
      clock.set(i * 1000);
      reg.record(attempt(`i${i}`, true), "sess");
    }
    // Window [2000, 5000] inclusive captures attempts at 2000,3000,4000,5000 = 4.
    const m = offloadingMetrics(db, 5000, 2000, null);
    expect(m.attempts).toBe(4);
    // All four were unassisted-correct -> ratio 1.0 (4 attempts is under floor, so undefined).
    expect(m.attempts).toBeLessThan(METRICS_MIN_ATTEMPTS);
    expect(m.unassistedSuccessRatio).toBeUndefined();
    // A wider window [1000, 6000] holds all 6 -> floor met, ratio 1.0.
    const wide = offloadingMetrics(db, 6000, 1000, null);
    expect(wide.attempts).toBe(6);
    expect(wide.unassistedSuccessRatio).toBeCloseTo(1.0, 10);
  });

  test("null fromMs is all-time up to toMs", () => {
    const { reg, db, clock } = setup();
    for (let i = 1; i <= 5; i++) {
      clock.set(i * 1000);
      proposeItem(reg, `i${i}`);
      reg.record(attempt(`i${i}`, true), "sess");
    }
    const m = offloadingMetrics(db, 5000, null, null);
    expect(m.attempts).toBe(5);
    expect(m.windowFromMs).toBeNull();
    expect(m.windowToMs).toBe(5000);
  });
});

describe("offloadingMetrics — track scoping", () => {
  test("a track filter counts only that track's Items' attempts", () => {
    const { reg, db, clock } = setup();
    // A second Track + Concept; an Item under it.
    reg.openTrack("trk2", "Go", "sess", false);
    reg.upsertConcept("c2", "Goroutines", "trk2", [], "sess", false);
    for (let i = 1; i <= 5; i++) proposeItem(reg, `a${i}`, "c1");
    proposeItem(reg, "b1", "c2");
    for (let i = 1; i <= 5; i++) reg.record(attempt(`a${i}`, true), "sess");
    reg.record(attempt("b1", false), "sess");

    const t1 = offloadingMetrics(db, clock(), null, "trk");
    expect(t1.attempts).toBe(5);
    expect(t1.track).toBe("trk");
    expect(t1.unassistedSuccessRatio).toBeCloseTo(1.0, 10);

    const t2 = offloadingMetrics(db, clock(), null, "trk2");
    expect(t2.attempts).toBe(1); // only b1
    expect(t2.unassistedSuccessRatio).toBeUndefined(); // under floor

    const all = offloadingMetrics(db, clock(), null, null);
    expect(all.attempts).toBe(6);
  });
});

describe("retentionTrend — longitudinal learning-outcome signal (Phase 5b/5c)", () => {
  test("retention is the mean current recall over taught (scheduled+attempted) Items only", () => {
    const { reg, db, clock } = setup();
    // Two taught-and-attempted Items, one taught-but-never-attempted, one proposed-only.
    teach(reg, "i1");
    teach(reg, "i2");
    teach(reg, "i3"); // scheduled but never attempted -> not "taught and retained"
    proposeItem(reg, "i4"); // proposed only, no fsrs -> excluded
    reg.record(attempt("i1", true), "sess");
    reg.record(attempt("i2", true), "sess");
    const t = retentionTrend(db, clock(), null);
    // Only i1 and i2 are scheduled AND attempted.
    expect(t.taughtItems).toBe(2);
    expect(t.retention).toBeDefined();
    // Freshly reviewed cards: recall is a real probability in (0,1], here ~1 right after review.
    expect(t.retention as number).toBeGreaterThan(0);
    expect(t.retention as number).toBeLessThanOrEqual(1);
  });

  test("no taught-and-attempted Items -> retention undefined, taughtItems 0 (never a fake 0%)", () => {
    const { reg, db, clock } = setup();
    teach(reg, "i1"); // scheduled but never attempted
    proposeItem(reg, "i2"); // proposed only
    const t = retentionTrend(db, clock(), null);
    expect(t.taughtItems).toBe(0);
    expect(t.retention).toBeUndefined();
  });

  test("retention decays as the clock advances past the review (reads the live forgetting curve)", () => {
    const { reg, db, clock } = setup();
    teach(reg, "i1");
    reg.record(attempt("i1", true), "sess");
    const fresh = retentionTrend(db, clock(), null).retention as number;
    // 30 days later the same taught Item's recall has dropped (no reschedule — a pure curve read).
    const later = retentionTrend(db, clock() + 30 * 86_400_000, null).retention as number;
    expect(later).toBeLessThan(fresh);
  });

  test("below the attempt floor the unassisted trend is undefined, attempts counted honestly", () => {
    const { reg, db, clock } = setup();
    for (let i = 1; i <= 3; i++) {
      teach(reg, `i${i}`);
      reg.record(attempt(`i${i}`, true), "sess");
    }
    const t = retentionTrend(db, clock(), null);
    expect(t.attempts).toBe(3); // under the floor (5)
    expect(t.earlyUnassisted).toBeUndefined();
    expect(t.recentUnassisted).toBeUndefined();
    expect(t.unassistedSuccessDelta).toBeUndefined();
    // Retention is still reported — it is gated on taught Items, not the attempt floor.
    expect(t.retention).toBeDefined();
  });

  test("at the floor the early/recent halves split chronologically and the delta is recent-early", () => {
    const { reg, db, clock } = setup();
    // 6 attempts oldest-first: the EARLY half (first 3) all wrong, the RECENT half (last 3) all
    // unassisted-correct. Distinct Items so hint_state never crosses them. mid = floor(6/2) = 3.
    for (let i = 1; i <= 6; i++) teach(reg, `i${i}`);
    for (let i = 1; i <= 6; i++) {
      clock.set(1000 + i * 1000);
      reg.record(attempt(`i${i}`, i > 3), "sess");
    }
    const t = retentionTrend(db, 1000 + 7000, null);
    expect(t.attempts).toBe(6);
    // Early half (i1,i2,i3 wrong): 0/3 unassisted. Recent half (i4,i5,i6 correct-no-hint): 3/3.
    expect(t.earlyUnassisted).toBeCloseTo(0, 10);
    expect(t.recentUnassisted).toBeCloseTo(1, 10);
    expect(t.unassistedSuccessDelta).toBeCloseTo(1, 10); // a clean improvement over time
  });

  test("an odd attempt count puts the extra attempt in the RECENT half (more-current evidence)", () => {
    const { reg, db, clock } = setup();
    // 7 attempts: mid = floor(7/2) = 3, so early = first 3, recent = last 4. First 3 wrong, rest right.
    for (let i = 1; i <= 7; i++) teach(reg, `i${i}`);
    for (let i = 1; i <= 7; i++) {
      clock.set(1000 + i * 1000);
      reg.record(attempt(`i${i}`, i > 3), "sess");
    }
    const t = retentionTrend(db, 1000 + 8000, null);
    expect(t.attempts).toBe(7);
    expect(t.earlyUnassisted).toBeCloseTo(0, 10); // 0/3
    expect(t.recentUnassisted).toBeCloseTo(1, 10); // 4/4
  });

  test("reveals are excluded from the attempt halves (offloads, not attempts)", () => {
    const { reg, db, clock } = setup();
    for (let i = 1; i <= 5; i++) {
      teach(reg, `i${i}`);
      reg.record(attempt(`i${i}`, true), "sess");
    }
    // A learner-initiated reveal on i5 adds a grade_report row that is NOT an attempt.
    reg.record({ kind: "revealed", item: "i5", learnerInitiated: true }, "sess");
    const t = retentionTrend(db, clock(), null);
    expect(t.attempts).toBe(5); // the reveal is not counted as a 6th attempt
  });

  test("track scoping counts only that Track's taught Items and attempts", () => {
    const { reg, db, clock } = setup();
    reg.openTrack("trk2", "Go", "sess", false);
    reg.upsertConcept("c2", "Goroutines", "trk2", [], "sess", false);
    for (let i = 1; i <= 5; i++) {
      teach(reg, `a${i}`, "c1");
      reg.record(attempt(`a${i}`, true), "sess");
    }
    teach(reg, "b1", "c2");
    reg.record(attempt("b1", false), "sess");

    const t1 = retentionTrend(db, clock(), "trk");
    expect(t1.track).toBe("trk");
    expect(t1.taughtItems).toBe(5);
    expect(t1.attempts).toBe(5);

    const t2 = retentionTrend(db, clock(), "trk2");
    expect(t2.taughtItems).toBe(1);
    expect(t2.attempts).toBe(1); // under floor -> delta undefined
    expect(t2.unassistedSuccessDelta).toBeUndefined();

    const all = retentionTrend(db, clock(), null);
    expect(all.attempts).toBe(6);
    expect(all.taughtItems).toBe(6);
  });
});

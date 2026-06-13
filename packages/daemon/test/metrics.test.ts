import { describe, expect, test } from "bun:test";
import {
  type ArtifactRef,
  type Item,
  type ItemBody,
  METRICS_MIN_ATTEMPTS,
  type Signal,
} from "@tuitor/schemas";
import { openDb, Registrar } from "../src/index";
import { offloadingMetrics } from "../src/metrics";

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

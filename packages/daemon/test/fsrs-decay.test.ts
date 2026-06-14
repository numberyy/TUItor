import { describe, expect, test } from "bun:test";
import type { FsrsState } from "@tuitor/schemas";
import { curveRetrievability, predictedDropMs } from "../src/fsrs";

// Decay-aware planning (v0.4 exit #3): predictedDropMs is a PURE closed-form inversion of the
// FSRS-6 forgetting curve off the stored stability — no scheduler, no clock, no network. These
// tests pin the inversion to the curve it inverts (forgetting_curve via curveRetrievability): at
// the predicted drop time, retrievability really is the threshold; a card with no evidence
// forecasts nothing; an already-decayed card forecasts 0 days, never a future drop.

const DAY = 86_400_000;

// Days from `nowMs` until the predicted drop, derived from predictedDropMs the same way the
// forecast does: undefined with no evidence, max(0, …) so an already-past drop reads 0 days.
function daysUntilDrop(
  state: Parameters<typeof predictedDropMs>[0],
  threshold: number,
  nowMs: number,
): number | undefined {
  const dropMs = predictedDropMs(state, threshold, nowMs);
  return dropMs === undefined ? undefined : Math.max(0, (dropMs - nowMs) / DAY);
}

const REVIEWED = "2026-06-01T00:00:00.000Z";
const REVIEWED_MS = new Date(REVIEWED).getTime();

// A reviewed card with a chosen stability (in days). FSRS defines stability as the time to reach 90%
// recall, so a known stability gives an exact, checkable days-until-drop. Pass `reviewed: false` for
// a never-reviewed card (no lastReview — the no-evidence case).
function card(stability: number, reviewed = true): FsrsState {
  return {
    due: REVIEWED,
    stability,
    difficulty: 5,
    scheduledDays: stability,
    learningSteps: 0,
    reps: 1,
    lapses: 0,
    state: "review",
    lastReview: reviewed ? REVIEWED : undefined,
  };
}

describe("predictedDropMs / daysUntilDrop (FSRS-6 forgetting-curve inversion)", () => {
  test("retrievability hits 0.9 at exactly the stability (S days) — the FSRS definition", () => {
    const days = daysUntilDrop(card(10), 0.9, REVIEWED_MS);
    expect(days).toBeCloseTo(10, 6);
  });

  test("at the predicted drop time, retrievability really equals the threshold (cross-checked vs the curve)", () => {
    for (const stability of [1, 5, 30]) {
      for (const threshold of [0.9, 0.8, 0.7]) {
        const days = daysUntilDrop(card(stability), threshold, REVIEWED_MS);
        expect(days).toBeDefined();
        // forgetting_curve at `days` elapsed for this stability returns the threshold we inverted.
        expect(curveRetrievability(days as number, stability)).toBeCloseTo(threshold, 6);
      }
    }
  });

  test("a known stability gives a sane days-until-drop (smaller stability decays sooner)", () => {
    const weak = daysUntilDrop(card(2), 0.9, REVIEWED_MS) as number;
    const strong = daysUntilDrop(card(20), 0.9, REVIEWED_MS) as number;
    expect(weak).toBeCloseTo(2, 6);
    expect(strong).toBeCloseTo(20, 6);
    expect(weak).toBeLessThan(strong);
  });

  test("a card already below threshold forecasts 0 days (the drop is past, never a future drop)", () => {
    // S=2 ⇒ drops below 0.9 at +2d; read it at +30d, well after.
    const days = daysUntilDrop(card(2), 0.9, REVIEWED_MS + 30 * DAY);
    expect(days).toBe(0);
    // predictedDropMs pins the (past) drop to the lastReview ms, never a moment after now.
    expect(predictedDropMs(card(2), 0.9, REVIEWED_MS + 30 * DAY)).toBe(REVIEWED_MS);
  });

  test("a card with no evidence (no lastReview) forecasts nothing — undefined, never 0", () => {
    expect(predictedDropMs(card(10, false), 0.9, REVIEWED_MS)).toBeUndefined();
    expect(daysUntilDrop(card(10, false), 0.9, REVIEWED_MS)).toBeUndefined();
    expect(predictedDropMs(undefined, 0.9, REVIEWED_MS)).toBeUndefined();
  });

  test("pure: same inputs, byte-identical output (no ambient clock or randomness)", () => {
    expect(predictedDropMs(card(7), 0.85, REVIEWED_MS)).toBe(
      predictedDropMs(card(7), 0.85, REVIEWED_MS),
    );
  });
});

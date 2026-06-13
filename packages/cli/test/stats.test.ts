import { describe, expect, test } from "bun:test";
import { METRICS_MIN_ATTEMPTS, METRICS_VERSION, type OffloadingMetrics } from "@tuitor/schemas";
import { formatStats } from "../src/stats";

// `tuitor stats` output (v0.2): plain numbers, no judgement copy, with the honest "not enough data
// yet" floor instead of a misleading rate over a thin sample.

function metrics(over: Partial<OffloadingMetrics>): OffloadingMetrics {
  return {
    version: METRICS_VERSION,
    track: null,
    windowFromMs: null,
    windowToMs: 1000,
    attempts: 0,
    ...over,
  };
}

describe("formatStats", () => {
  test("below the floor: rates print 'not enough data yet' with the honest count", () => {
    const out = formatStats(metrics({ attempts: 2 }));
    expect(out).toContain("offloading health (all tracks, 2 attempts)");
    expect(out).toContain(`not enough data yet (2/${METRICS_MIN_ATTEMPTS} attempts)`);
    // No fabricated percentage when undefined.
    expect(out).not.toContain("%");
  });

  test("at/above the floor: rates print as percentages and a hint-depth number", () => {
    const out = formatStats(
      metrics({
        attempts: 10,
        immediateRevealRate: 0.25,
        meanHintDepth: 1.5,
        unassistedSuccessRatio: 0.6,
      }),
    );
    expect(out).toContain("immediate-reveal rate: 25.0%");
    expect(out).toContain("unassisted-success ratio: 60.0%");
    expect(out).toContain("mean hint depth: 1.50");
  });

  test("a track scope names the track", () => {
    const out = formatStats(metrics({ track: "track:rust", attempts: 0 }));
    expect(out).toContain("offloading health (track track:rust, 0 attempts)");
  });

  test("no judgement copy — only labels and numbers", () => {
    const out = formatStats(
      metrics({
        attempts: 8,
        immediateRevealRate: 0.9,
        meanHintDepth: 2,
        unassistedSuccessRatio: 0.1,
      }),
    );
    // A high reveal rate / low success would be where a scold lives; assert none of those words.
    for (const word of ["bad", "good", "warning", "concern", "great", "poor"]) {
      expect(out.toLowerCase()).not.toContain(word);
    }
  });
});

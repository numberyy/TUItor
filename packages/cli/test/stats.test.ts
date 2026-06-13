import { describe, expect, test } from "bun:test";
import {
  type LibraryOverview,
  METRICS_MIN_ATTEMPTS,
  METRICS_VERSION,
  type OffloadingMetrics,
} from "@tuitor/schemas";
import { formatLibrary, formatStats } from "../src/stats";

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

// M4 — the reuse metric the library MUST surface before it ships (v0.3 prereqs §5). `tuitor library`
// renders the per-component counters; this proves the metric is shown, not just stored.
describe("formatLibrary", () => {
  function overview(components: LibraryOverview["components"]): LibraryOverview {
    return { components };
  }

  test("an empty library reads honestly as empty", () => {
    expect(formatLibrary(overview([]), 1000)).toContain("empty");
  });

  test("shows id, rung, and the reuse metric (usage + crash counts) per component", () => {
    const out = formatLibrary(
      overview([
        {
          id: "viz@1.0.0",
          name: "viz",
          version: "1.0.0",
          rung: "blessed",
          usageCount: 5,
          crashCount: 1,
          blessedMs: 0,
        },
      ]),
      86_400_000, // one day after bless
    );
    expect(out).toContain("viz@1.0.0 [blessed]");
    expect(out).toContain("used 5");
    expect(out).toContain("crashed 1");
    // The reuse metric is computed and shown (5 uses over ~1 day).
    expect(out).toContain("reuse/day 5.00");
  });

  test("a component with no bless stamp shows reuse n/a (the metric counts from bless)", () => {
    const out = formatLibrary(
      overview([
        {
          id: "draft@1.0.0",
          name: "draft",
          version: "1.0.0",
          rung: "quarantined",
          usageCount: 0,
          crashCount: 0,
        },
      ]),
      1000,
    );
    expect(out).toContain("draft@1.0.0 [quarantined]");
    expect(out).toContain("reuse/day n/a");
  });
});

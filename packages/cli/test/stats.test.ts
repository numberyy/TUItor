import { describe, expect, test } from "bun:test";
import {
  type LibraryOverview,
  METRICS_MIN_ATTEMPTS,
  METRICS_VERSION,
  type OffloadingMetrics,
  type RetentionTrend,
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
  test("below the floor: ONE honest block — what is known, what unlocks, which commands", () => {
    const out = formatStats(metrics({ attempts: 2 }));
    expect(out).toContain("offloading health (all tracks, 2 attempts)");
    // What IS known, and what unlocks the numbers.
    expect(out).toContain("2 graded attempts recorded so far — 3 more unlock the rates");
    // Which metrics are waiting, and which commands produce graded attempts.
    expect(out).toContain("immediate-reveal rate, mean hint depth, unassisted-success ratio");
    expect(out).toContain("`tuitor learn`");
    expect(out).toContain("`tuitor review`");
    // No fabricated percentage when undefined, and no per-metric apology wall.
    expect(out).not.toContain("%");
    expect(out).not.toContain("not enough data yet");
  });

  test("below the floor: singular grammar at 1 recorded / 1 remaining", () => {
    expect(formatStats(metrics({ attempts: 1 }))).toContain("1 graded attempt recorded so far");
    expect(formatStats(metrics({ attempts: METRICS_MIN_ATTEMPTS - 1 }))).toContain(
      "1 more unlock the rates",
    );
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
    // The per-metric layout stays clean of the sparse-state copy.
    expect(out).not.toContain("unlock the rates");
    expect(out).not.toContain("tuitor learn");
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

  test("without a trend the offloading block is unchanged (no learning-outcome section)", () => {
    const out = formatStats(metrics({ attempts: 10, unassistedSuccessRatio: 0.5 }));
    expect(out).not.toContain("learning outcome");
  });
});

// The longitudinal learning-outcome block (Phase 5b/5c): N-day retention of taught Items + the
// unassisted-success trend, rendered alongside the offloading snapshot so effortful friction reads as
// progress. Same honest "not enough data yet" floor; no judgement copy.
describe("formatStats — learning-outcome trend", () => {
  function trend(over: Partial<RetentionTrend>): RetentionTrend {
    return {
      version: METRICS_VERSION,
      track: null,
      nowMs: 1000,
      taughtItems: 0,
      attempts: 0,
      ...over,
    };
  }

  test("retention prints as a percentage when taught Items exist", () => {
    const out = formatStats(
      metrics({ attempts: 10 }),
      trend({ taughtItems: 4, retention: 0.82, attempts: 10 }),
    );
    expect(out).toContain("learning outcome (all tracks, 4 taught item(s))");
    expect(out).toContain("retention of taught items: 82.0%");
  });

  test("no taught Items reads honestly, never a fake 0%", () => {
    const out = formatStats(metrics({ attempts: 2 }), trend({ taughtItems: 0, attempts: 2 }));
    expect(out).toContain("retention of taught items: no taught items reviewed yet");
  });

  test("the unassisted-success trend shows early → recent and a signed delta", () => {
    const out = formatStats(
      metrics({ attempts: 8 }),
      trend({
        taughtItems: 3,
        retention: 0.7,
        attempts: 8,
        earlyUnassisted: 0.25,
        recentUnassisted: 0.75,
        unassistedSuccessDelta: 0.5,
      }),
    );
    expect(out).toContain("unassisted-success trend: 25.0% → 75.0% (+50.0%)");
  });

  test("below the trend floor (with sufficient offloading data) the trend line stays honest", () => {
    // Offloading above the floor, trend below it: the standalone apology still prints here,
    // because the sparse block (which would explain the floor) is absent.
    const out = formatStats(
      metrics({
        attempts: 8,
        immediateRevealRate: 0.2,
        meanHintDepth: 1,
        unassistedSuccessRatio: 0.5,
      }),
      trend({ taughtItems: 1, attempts: 3 }),
    );
    expect(out).toContain(
      `unassisted-success trend: not enough data yet (3/${METRICS_MIN_ATTEMPTS} attempts)`,
    );
  });

  test("sparse offloading data folds the trend apology into the one sparse block", () => {
    const out = formatStats(
      metrics({ attempts: 2 }),
      trend({ taughtItems: 3, retention: 0.9, attempts: 2 }),
    );
    // Retention is real data and still prints; the duplicate attempt-floor apology does not.
    expect(out).toContain("retention of taught items: 90.0%");
    expect(out).toContain("2 graded attempts recorded so far");
    expect(out).not.toContain("not enough data yet");
  });

  test("a regression (negative delta) prints without a + sign and no judgement copy", () => {
    const out = formatStats(
      metrics({ attempts: 8 }),
      trend({
        taughtItems: 2,
        retention: 0.6,
        attempts: 8,
        earlyUnassisted: 0.8,
        recentUnassisted: 0.5,
        unassistedSuccessDelta: -0.3,
      }),
    );
    expect(out).toContain("unassisted-success trend: 80.0% → 50.0% (-30.0%)");
    for (const word of ["bad", "good", "warning", "concern", "great", "poor", "worse", "better"]) {
      expect(out.toLowerCase()).not.toContain(word);
    }
  });

  test("a track scope names the track in the outcome header too", () => {
    const out = formatStats(
      metrics({ track: "track:rust", attempts: 0 }),
      trend({ track: "track:rust", taughtItems: 0, attempts: 0 }),
    );
    expect(out).toContain("learning outcome (track track:rust, 0 taught item(s))");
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
    // Never used: no bless affordance line — nothing has earned it yet.
    expect(out).not.toContain("tuitor bless");
  });

  // The bless affordance (search/mount coherence follow-up): reused, crash-free quarantined
  // components are named as bless candidates. A printed HINT only — blessing stays a human act
  // (ADR-0014: no auto-bless); the formatter must never do more than suggest the command.
  test("reused, crash-free quarantined components earn one bless-affordance line naming the top candidate", () => {
    const quarantined = (id: string, usageCount: number, crashCount = 0) => ({
      id,
      name: id.split("@")[0] as string,
      version: "1.0.0",
      rung: "quarantined" as const,
      usageCount,
      crashCount,
    });
    const out = formatLibrary(
      overview([
        quarantined("viz@1.0.0", 5),
        quarantined("chart@1.0.0", 2),
        // Crashy: not a candidate, and must not be counted.
        quarantined("flaky@1.0.0", 9, 3),
      ]),
      1000,
    );
    // Two candidates counted; the most-used one is named.
    expect(out).toContain(
      "2 reused, crash-free component(s) are quarantined — make one durable: tuitor bless viz@1.0.0",
    );
  });

  test("no affordance line when the only quarantined components are unused or crashy", () => {
    const out = formatLibrary(
      overview([
        {
          id: "flaky@1.0.0",
          name: "flaky",
          version: "1.0.0",
          rung: "quarantined",
          usageCount: 4,
          crashCount: 1,
        },
        {
          id: "shiny@1.0.0",
          name: "shiny",
          version: "1.0.0",
          rung: "blessed",
          usageCount: 9,
          crashCount: 0,
          blessedMs: 0,
        },
      ]),
      1000,
    );
    expect(out).not.toContain("tuitor bless");
  });
});

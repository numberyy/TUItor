import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { UsageReport } from "@tuitor/schemas";
import { type TurnUsage, usageReportExtension } from "../src/pi";

// The cache-telemetry seam of the cost meter (ADR-0011 economics made measurable). pi's provider
// usage carries cacheRead/cacheWrite alongside input/output; usageReportExtension must forward them
// on TurnUsage — including a REAL 0 (a genuinely missed cache is a 0, not an absence) — and must
// forward NOTHING when the payload has no cache fields, so `tuitor doctor` can tell "provider
// reports no cache telemetry" apart from "cache never hit" and never fakes a number. These tests
// drive the extension factory directly with fixture usage payloads (no faux session needed: the
// mapping under test is payload → TurnUsage, and the turn_end plumbing is covered in pi.test.ts).

// Stand up the extension against a stub ExtensionAPI that captures the turn_end handler, so a test
// can fire fixture payloads at it directly.
function makeExtension() {
  const reports: TurnUsage[] = [];
  let handler: ((event: { message: unknown }) => void) | undefined;
  const api = {
    on: (name: string, fn: (event: { message: unknown }) => void) => {
      if (name === "turn_end") handler = fn;
    },
  } as unknown as ExtensionAPI;
  usageReportExtension((u) => reports.push(u))(api);
  if (!handler) throw new Error("usageReportExtension registered no turn_end handler");
  return { reports, fire: handler };
}

describe("usageReportExtension — provider cache telemetry on TurnUsage", () => {
  test("a healthy-cache payload forwards cacheRead/cacheWrite as measured numbers", () => {
    const { reports, fire } = makeExtension();
    fire({
      message: {
        role: "assistant",
        usage: {
          input: 1200,
          output: 300,
          cacheRead: 45_000,
          cacheWrite: 800,
          cost: { total: 0.012 },
        },
      },
    });
    expect(reports).toEqual([
      {
        inputTokens: 1200,
        outputTokens: 300,
        costUsd: 0.012,
        cacheReadTokens: 45_000,
        cacheWriteTokens: 800,
      },
    ]);
  });

  test("a broken-cache payload (0 reads) forwards a REAL 0, never drops it", () => {
    // 0 is a measurement — the cache genuinely never hit. Dropping it would collapse the broken
    // cache into the no-telemetry case and hide the exact failure doctor exists to surface.
    const { reports, fire } = makeExtension();
    fire({
      message: {
        role: "assistant",
        usage: { input: 52_000, output: 400, cacheRead: 0, cacheWrite: 52_000 },
      },
    });
    expect(reports[0]?.cacheReadTokens).toBe(0);
    expect(reports[0]?.cacheWriteTokens).toBe(52_000);
  });

  test("a payload WITHOUT cache fields forwards no cache numbers at all (no faked 0)", () => {
    const { reports, fire } = makeExtension();
    fire({
      message: {
        role: "assistant",
        usage: { input: 900, output: 120, cost: { total: 0.004 } },
      },
    });
    expect(reports.length).toBe(1);
    expect(reports[0]).toEqual({ inputTokens: 900, outputTokens: 120, costUsd: 0.004 });
    expect("cacheReadTokens" in (reports[0] as object)).toBe(false);
    expect("cacheWriteTokens" in (reports[0] as object)).toBe(false);
  });

  test("non-assistant and usage-less turns still report nothing", () => {
    const { reports, fire } = makeExtension();
    fire({ message: { role: "user" } });
    fire({ message: { role: "assistant" } });
    expect(reports).toEqual([]);
  });

  test("every TurnUsage shape crosses the reportUsage wire schema unchanged", () => {
    // main.ts sends TurnUsage verbatim as the reportUsage params; the journal is what doctor reads.
    // Both the cache-bearing and cache-less shapes must round-trip UsageReport without loss.
    const withCache: TurnUsage = {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 4000,
      cacheWriteTokens: 0,
    };
    const withoutCache: TurnUsage = { inputTokens: 10, outputTokens: 5, costUsd: 0.001 };
    expect(UsageReport.parse(withCache)).toEqual(withCache);
    const parsed = UsageReport.parse(withoutCache);
    expect(parsed.cacheReadTokens).toBeUndefined();
    expect(parsed.cacheWriteTokens).toBeUndefined();
  });
});

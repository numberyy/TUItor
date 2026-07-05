import { describe, expect, test } from "bun:test";
import { UsageReport } from "../src/metrics";

// UsageReport's cache-telemetry fields (ADR-0011 economics made measurable). The evolution is
// ADDITIVE (STABILITY): the pre-cache shape must keep parsing byte-for-byte, the new fields are
// optional, and absence stays distinguishable from 0 — "provider reports no cache telemetry" and
// "cache genuinely never hit" are different facts and must never collapse into one.

describe("UsageReport — additive cache telemetry", () => {
  test("the pre-cache shape still parses unchanged (additive evolution)", () => {
    const old = { inputTokens: 100, outputTokens: 20, costUsd: 0.01 };
    const parsed = UsageReport.parse(old);
    expect(parsed.inputTokens).toBe(100);
    expect(parsed.cacheReadTokens).toBeUndefined();
    expect(parsed.cacheWriteTokens).toBeUndefined();
  });

  test("a cache-bearing report round-trips, including a REAL 0 read", () => {
    const report = {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 48_000,
    };
    const parsed = UsageReport.parse(report);
    expect(parsed.cacheReadTokens).toBe(0);
    expect(parsed.cacheWriteTokens).toBe(48_000);
  });

  test("negative or fractional cache tokens are rejected (measured token counts only)", () => {
    const base = { inputTokens: 1, outputTokens: 1 };
    expect(() => UsageReport.parse({ ...base, cacheReadTokens: -1 })).toThrow();
    expect(() => UsageReport.parse({ ...base, cacheWriteTokens: 1.5 })).toThrow();
  });
});

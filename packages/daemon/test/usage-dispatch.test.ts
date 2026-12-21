import { describe, expect, test } from "bun:test";
import type { SessionUsage } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { req } from "./helpers";

// The cost meter: reportUsage folds each turn's measured usage into the session cumulative, which the
// status bar shows, and is journaled. The cumulative is daemon-instance state.

describe("reportUsage — the cost meter", () => {
  test("reports accumulate into the session cumulative and are journaled", () => {
    const d = new Dispatch(openDb(":memory:"));
    d.handle(req("learnTrack", { track: "t", topic: "T", session: "s" }, 0, "c0", "s", "renderer"));
    const r1 = d.handle(
      req(
        "reportUsage",
        { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
        1,
        "u1",
        "s",
        "agent",
      ),
    );
    expect(r1.result.outcome).toBe("ok");
    const v1 = (r1.result as { value: SessionUsage }).value;
    expect(v1.totalTokens).toBe(120);
    expect(v1.costUsd).toBeCloseTo(0.01, 10);

    const r2 = d.handle(
      req(
        "reportUsage",
        { inputTokens: 50, outputTokens: 30, costUsd: 0.02 },
        2,
        "u2",
        "s",
        "agent",
      ),
    );
    const cum = (r2.result as { value: SessionUsage }).value;
    expect(cum.inputTokens).toBe(150);
    expect(cum.outputTokens).toBe(50);
    expect(cum.totalTokens).toBe(200);
    expect(cum.costUsd).toBeCloseTo(0.03, 10);

    // Journaled: the two reportUsage calls re-parse from the journal.
    const journaled = d.journal.read("s").filter((e) => e.request.method === "reportUsage");
    expect(journaled.length).toBe(2);
  });

  test("a report with no cost keeps the prior cumulative cost (never a fabricated $0)", () => {
    const d = new Dispatch(openDb(":memory:"));
    // First report carries no cost: costUsd stays undefined (tokens only).
    const r1 = d.handle(
      req("reportUsage", { inputTokens: 10, outputTokens: 5 }, 1, "u1", "s", "agent"),
    );
    expect((r1.result as { value: SessionUsage }).value.costUsd).toBeUndefined();
    // Then a report WITH cost: cost begins accumulating.
    const r2 = d.handle(
      req(
        "reportUsage",
        { inputTokens: 10, outputTokens: 5, costUsd: 0.05 },
        2,
        "u2",
        "s",
        "agent",
      ),
    );
    expect((r2.result as { value: SessionUsage }).value.costUsd).toBeCloseTo(0.05, 10);
    // A later no-cost report leaves the cumulative cost intact, not reset.
    const r3 = d.handle(
      req("reportUsage", { inputTokens: 1, outputTokens: 1 }, 3, "u3", "s", "agent"),
    );
    expect((r3.result as { value: SessionUsage }).value.costUsd).toBeCloseTo(0.05, 10);
  });
});

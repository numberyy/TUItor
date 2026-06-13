import { describe, expect, test } from "bun:test";
import type { SessionUsage } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { req } from "./helpers";

// The cost meter (v0.2; prerequisites "cost meter"): reportUsage folds each turn's measured usage
// into the session cumulative and is journaled; sessionUsage reads the cumulative for the status
// bar. Both are daemon-instance state, special-cased at Dispatch like emitEvent/setWakePolicy.

function usageOf(d: Dispatch, session: string, nowMs: number, callId: string): SessionUsage {
  const res = d.handle(req("sessionUsage", {}, nowMs, callId, session, "renderer"));
  if (res.result.outcome !== "ok") throw new Error("sessionUsage refused");
  return res.result.value as SessionUsage;
}

describe("reportUsage / sessionUsage — the cost meter", () => {
  test("reports accumulate into the session cumulative and are journaled", () => {
    const d = new Dispatch(openDb(":memory:"));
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

    d.handle(
      req(
        "reportUsage",
        { inputTokens: 50, outputTokens: 30, costUsd: 0.02 },
        2,
        "u2",
        "s",
        "agent",
      ),
    );
    const cum = usageOf(d, "s", 3, "u3");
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

  test("sessionUsage on an unused session is a zeroed cumulative", () => {
    const d = new Dispatch(openDb(":memory:"));
    const cum = usageOf(d, "fresh", 1, "u1");
    expect(cum.totalTokens).toBe(0);
    expect(cum.inputTokens).toBe(0);
    expect(cum.costUsd).toBeUndefined();
  });

  test("usage is cleared at session close (no leak across id reuse)", () => {
    const d = new Dispatch(openDb(":memory:"));
    d.handle(req("openTrack", { id: "t", topic: "x", session: "s" }, 1, "o1", "s", "renderer"));
    d.handle(req("openSession", { id: "s", track: "t" }, 2, "o2", "s", "renderer"));
    d.handle(req("reportUsage", { inputTokens: 100, outputTokens: 100 }, 3, "u1", "s", "agent"));
    expect(usageOf(d, "s", 4, "u2").totalTokens).toBe(200);
    d.handle(req("closeSession", { session: "s" }, 5, "c1", "s", "renderer"));
    expect(usageOf(d, "s", 6, "u3").totalTokens).toBe(0);
  });

  test("a sessionless reportUsage refuses, never throws", () => {
    const d = new Dispatch(openDb(":memory:"));
    const res = d.handle(
      req("reportUsage", { inputTokens: 1, outputTokens: 1 }, 1, "u1", undefined, "agent"),
    );
    expect(res.result.outcome).toBe("refusal");
  });

  test("malformed reportUsage params refuse", () => {
    const d = new Dispatch(openDb(":memory:"));
    const res = d.handle(
      req("reportUsage", { inputTokens: -1, outputTokens: 1 }, 1, "u1", "s", "agent"),
    );
    expect(res.result.outcome).toBe("refusal");
  });
});

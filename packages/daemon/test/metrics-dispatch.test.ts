import { describe, expect, test } from "bun:test";
import { METRICS_VERSION, type OffloadingMetrics, type RetentionTrend } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { MCQ, REF, req } from "./helpers";

// The offloadingMetrics Dispatch route (v0.2): `tuitor stats` reads this. A read route returning
// plain numbers + window metadata; no taint seam. track scoping rides the param.

function metrics(d: Dispatch, params: Record<string, unknown>, nowMs: number, callId: string) {
  const res = d.handle(req("offloadingMetrics", params, nowMs, callId, "s", "renderer"));
  if (res.result.outcome !== "ok") throw new Error("offloadingMetrics refused");
  return res.result.value as OffloadingMetrics;
}

function build(): Dispatch {
  const d = new Dispatch(openDb(":memory:"));
  let n = 0;
  // Inject the session into params for routes that declare it (propose/record/openTrack/…), exactly
  // as the renderer client does, since the bare req() builder only sets the context session.
  const call = (method: string, params: Record<string, unknown>, t: number) =>
    d.handle(req(method, { ...params, session: "s" }, t, `s-${n++}`, "s", "renderer"));
  call("openTrack", { id: "t", topic: "Rust", session: "s" }, 1);
  call("openSession", { id: "s", track: "t" }, 2);
  call("upsertConcept", { id: "c1", label: "Borrowing", track: "t", prereqs: [] }, 3);
  call("openActivity", { id: "a1", session: "s", kind: "quiz" }, 4);
  for (let i = 1; i <= 5; i++) {
    call(
      "propose",
      {
        proposal: {
          id: `i${i}`,
          graderType: "deterministic",
          prompt: "Which?",
          body: MCQ,
          hints: [
            { level: 1, text: "h1" },
            { level: 2, text: "h2" },
            { level: 3, text: "h3" },
          ],
          artifactRef: REF,
          conceptLinks: ["c1"],
          activityId: "a1",
        },
      },
      4 + i,
    );
    call(
      "record",
      {
        signal: {
          kind: "attempted",
          item: `i${i}`,
          activity: "a1",
          response: "a",
          outcome: { adapter: "deterministic", correct: true },
          hintsUsed: 0,
          context: "lesson",
        },
      },
      10 + i,
    );
  }
  return d;
}

describe("offloadingMetrics route", () => {
  test("returns the versioned snapshot with exact numbers at the floor", () => {
    const d = build();
    const m = metrics(d, { track: null, windowFromMs: null }, 100, "m1");
    expect(m.version).toBe(METRICS_VERSION);
    expect(m.attempts).toBe(5);
    expect(m.unassistedSuccessRatio).toBeCloseTo(1.0, 10);
    expect(m.track).toBeNull();
    expect(m.windowFromMs).toBeNull();
  });

  test("track scoping rides the param", () => {
    const d = build();
    const m = metrics(d, { track: "t" }, 100, "m2");
    expect(m.track).toBe("t");
    expect(m.attempts).toBe(5);
    const empty = metrics(d, { track: "no-such-track" }, 100, "m3");
    expect(empty.attempts).toBe(0);
    expect(empty.unassistedSuccessRatio).toBeUndefined();
  });

  test("a nowMs param bounds the window upper edge", () => {
    const d = build();
    // All attempts happened at t<=15; a window ending before them is empty.
    const m = metrics(d, { track: null, nowMs: 5 }, 100, "m4");
    expect(m.attempts).toBe(0);
    expect(m.windowToMs).toBe(5);
  });
});

describe("retentionTrend route (Phase 5b/5c)", () => {
  function trend(d: Dispatch, params: Record<string, unknown>, nowMs: number, callId: string) {
    const res = d.handle(req("retentionTrend", params, nowMs, callId, "s", "renderer"));
    if (res.result.outcome !== "ok") throw new Error("retentionTrend refused");
    return res.result.value as RetentionTrend;
  }

  test("returns the versioned snapshot; attempts counted, retention undefined for unscheduled Items", () => {
    // build() proposes + attempts 5 Items but never ratifies/schedules them, so there are 5 attempts
    // but no taught (scheduled+attempted) Items — retention is undefined, attempts is 5.
    const d = build();
    const t = trend(d, { track: null }, 100, "rt1");
    expect(t.version).toBe(METRICS_VERSION);
    expect(t.attempts).toBe(5);
    expect(t.taughtItems).toBe(0);
    expect(t.retention).toBeUndefined();
    expect(t.track).toBeNull();
    expect(t.nowMs).toBe(100);
  });

  test("track resolves and scopes; an unknown track is empty", () => {
    const d = build();
    const t = trend(d, { track: "t" }, 100, "rt2");
    expect(t.track).toBe("t");
    expect(t.attempts).toBe(5);
    const empty = trend(d, { track: "no-such-track" }, 100, "rt3");
    expect(empty.attempts).toBe(0);
    expect(empty.taughtItems).toBe(0);
  });

  test("nowMs rides the param and pins the live retention read", () => {
    const d = build();
    const t = trend(d, { track: null, nowMs: 42 }, 100, "rt4");
    expect(t.nowMs).toBe(42);
  });
});

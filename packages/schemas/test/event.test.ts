import { describe, expect, test } from "bun:test";
import { EVENT_VERSION, Event, EventKind } from "@tuitor/schemas";

// The raw event stream (CONTEXT: event vs Signal). v3 adds `widget_continue` (G10/G11): the explicit
// learner "continue" from an exploratory widget that has no answer to grade, mirroring quiz_answered's
// wake economy. Adding a union member is a shape change, so EVENT_VERSION bumps in lockstep with the
// daemon's WAKE_POLICY_VERSION (which gains the matching coalesce row).

describe("Event stream — widget_continue advance from exploratory widgets (G10/G11)", () => {
  test("version is 3 (the widget_continue addition)", () => {
    expect(EVENT_VERSION).toBe(3);
  });

  test("widget_continue is in the closed EventKind vocabulary", () => {
    expect(EventKind.options).toContain("widget_continue");
  });

  test("a widget_continue event carries the widget's mount handle", () => {
    const e = Event.parse({ kind: "widget_continue", atMs: 1_000, handle: "h_slider" });
    expect(e.kind).toBe("widget_continue");
    if (e.kind === "widget_continue") expect(e.handle).toBe("h_slider");
  });

  test("widget_continue requires a handle (no anonymous continue)", () => {
    expect(Event.safeParse({ kind: "widget_continue", atMs: 1_000 }).success).toBe(false);
  });

  test("the pre-v3 kinds still parse unchanged", () => {
    expect(
      Event.safeParse({ kind: "quiz_answered", atMs: 1, item: "i", correct: true }).success,
    ).toBe(true);
    expect(
      Event.safeParse({ kind: "step_advanced", atMs: 1, handle: "h", from: -1, to: 0 }).success,
    ).toBe(true);
  });
});

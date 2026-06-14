import { describe, expect, test } from "bun:test";
import { listWindow } from "../src/theme";

// listWindow is the shared selectable-list-window math (home dashboard + open learner model). It is a
// pure function of (total, selected, visible): a half-open [start, end) slice that always contains the
// selected row, returns the full range when the list fits, and never returns a zero-height window.

describe("listWindow keeps the selected row inside a half-open [start, end) slice", () => {
  test("a short list (total ≤ visible) returns the full range — no window, no chrome", () => {
    expect(listWindow(3, 0, 10)).toEqual({ start: 0, end: 3 });
    expect(listWindow(3, 2, 3)).toEqual({ start: 0, end: 3 });
    expect(listWindow(0, 0, 10)).toEqual({ start: 0, end: 0 });
  });

  test("selected near the top keeps the window pinned at 0", () => {
    expect(listWindow(20, 0, 5)).toEqual({ start: 0, end: 5 });
    expect(listWindow(20, 4, 5)).toEqual({ start: 0, end: 5 });
  });

  test("selected in the middle scrolls so the cursor sits at the bottom edge", () => {
    // index 10 of 20, window of 5 → rows [6,11): 10 is the last visible row.
    expect(listWindow(20, 10, 5)).toEqual({ start: 6, end: 11 });
  });

  test("selected at the bottom clamps the window to the end", () => {
    expect(listWindow(20, 19, 5)).toEqual({ start: 15, end: 20 });
  });

  test("the window always contains selected and never exceeds the total", () => {
    for (let total = 1; total <= 30; total++) {
      for (let visible = 1; visible <= 8; visible++) {
        for (let selected = 0; selected < total; selected++) {
          const { start, end } = listWindow(total, selected, visible);
          expect(start).toBeGreaterThanOrEqual(0);
          expect(end).toBeLessThanOrEqual(total);
          expect(selected).toBeGreaterThanOrEqual(start);
          expect(selected).toBeLessThan(end);
          expect(end - start).toBeLessThanOrEqual(Math.max(1, visible));
        }
      }
    }
  });

  test("visible is floored at 1 so a tiny viewport still shows one row", () => {
    expect(listWindow(5, 3, 0)).toEqual({ start: 3, end: 4 });
    expect(listWindow(5, 0, -3)).toEqual({ start: 0, end: 1 });
  });
});

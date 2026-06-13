import { describe, expect, test } from "bun:test";
import { DashboardRenderable, type DashOverview } from "../src/dashboard";
import { setupRenderer } from "./helpers";

// The home dashboard (v0.4; ADR-0022): bare `tuitor` paints Subjects → Tracks (mastery + due) and the
// learner arrows to a Track and presses enter to continue it. These drive the real onKeyDown handler.

const OVERVIEW: DashOverview = {
  subjects: [
    {
      id: "subject:rust",
      label: "Rust",
      tracks: [
        { id: "track:rust-ownership", topic: "Rust ownership", concepts: 4, mastery: 0.6, due: 2 },
        {
          id: "track:rust-testing",
          topic: "Rust testing",
          concepts: 1,
          mastery: undefined,
          due: 0,
        },
      ],
    },
  ],
  ungrouped: [{ id: "track:linux", topic: "Linux basics", concepts: 3, mastery: 0.4, due: 1 }],
};

function key(name: string): never {
  return { name, ctrl: false, meta: false } as never;
}

describe("the home dashboard renders Subjects → Tracks and selects on enter", () => {
  test("the frame shows Subjects + mastery + due; arrow-down then enter selects the next Track", async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(90, 16);
    let selected: string | undefined;
    let quit = false;
    const dash = new DashboardRenderable(
      renderer,
      OVERVIEW,
      (t) => {
        selected = t;
      },
      () => {
        quit = true;
      },
    );
    renderer.root.add(dash);
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("Rust");
    expect(frame).toContain("Rust ownership");
    expect(frame).toContain("2 due");
    expect(frame).toContain("Linux basics"); // the ungrouped Track shows under "Other"

    // The first row is selected by default; arrow-down moves to the second, enter selects it.
    dash.onKeyDown?.(key("down"));
    dash.onKeyDown?.(key("return"));
    expect(selected).toBe("track:rust-testing");
    expect(quit).toBe(false);
  });

  test("q quits without selecting", async () => {
    const { renderer } = await setupRenderer(80, 12);
    let selected: string | undefined;
    let quit = false;
    const dash = new DashboardRenderable(
      renderer,
      OVERVIEW,
      (t) => {
        selected = t;
      },
      () => {
        quit = true;
      },
    );
    dash.onKeyDown?.(key("q"));
    expect(quit).toBe(true);
    expect(selected).toBeUndefined();
  });
});

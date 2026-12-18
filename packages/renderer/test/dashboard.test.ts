import { describe, expect, test } from "bun:test";
import { DashboardRenderable, type DashOverview, displayTitle } from "../src/dashboard";
import { setupRenderer } from "./helpers";

// The home dashboard (v0.4; ADR-0022): bare `tuitor` paints Subjects → Tracks (how far toward the
// target + due cards) and the
// learner arrows to a Track and presses enter to continue it. These drive the real onKeyDown handler.

const OVERVIEW: DashOverview = {
  subjects: [
    {
      id: "subject:rust",
      label: "Rust",
      tracks: [
        {
          id: "track:rust-ownership",
          topic: "Rust ownership",
          concepts: 4,
          overall: 0.6,
          complete: false,
          due: 2,
        },
        {
          id: "track:rust-testing",
          topic: "Rust testing",
          concepts: 1,
          overall: undefined,
          complete: false,
          due: 0,
        },
      ],
    },
  ],
  ungrouped: [
    { id: "track:linux", topic: "Linux basics", concepts: 3, overall: 0.4, complete: true, due: 1 },
  ],
};

function key(name: string): never {
  return { name, ctrl: false, meta: false } as never;
}

describe("the home dashboard renders Subjects → Tracks and selects on enter", () => {
  test("the frame shows Subjects + overall level + due; arrow-down then enter selects the next Track", async () => {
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
    expect(frame).toContain("▓▓▓░░ 60%  2 due");
    expect(frame).toContain("Linux basics"); // the ungrouped Track shows under "Other"
    expect(frame).toContain("✓ complete  1 due");

    // The first row is selected by default; arrow-down moves to the second, enter selects it.
    dash.onKeyDown?.(key("down"));
    dash.onKeyDown?.(key("return"));
    expect(selected).toBe("track:rust-testing");
    expect(quit).toBe(false);
  });

  test("a long overview windows the list: paging past the fold keeps the selected Track on screen with a 'more' indicator", async () => {
    // One Subject with many Tracks so the list overflows a short terminal (80×14). The window scrolls
    // only as the cursor reaches an edge, so the selected row stays painted instead of clipping below.
    const longOverview: DashOverview = {
      subjects: [
        {
          id: "subject:big",
          label: "Big subject",
          tracks: Array.from({ length: 14 }, (_, n) => ({
            id: `track:t${n}`,
            topic: `Track number ${n}`,
            concepts: 1,
            overall: 0.5,
            complete: false,
            due: 0,
          })),
        },
      ],
      ungrouped: [],
    };
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(80, 14);
    const dash = new DashboardRenderable(
      renderer,
      longOverview,
      () => {},
      () => {},
    );
    renderer.root.add(dash);
    await renderOnce();

    // Page well past the fold; the windowed row near the end must be on the captured frame.
    for (let n = 0; n < 12; n++) dash.onKeyDown?.(key("down"));
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("Track number 12"); // the selected row, far below the first page
    expect(frame).toContain("more"); // an overflow indicator shows rows are hidden
    expect(frame).not.toContain("Track number 0"); // the top rows scrolled out of the window
  });

  test("a window spanning several groups keeps the footer intact (group headings are two lines each)", async () => {
    // Two Subjects whose Tracks overflow the window so the window spans BOTH group headings. Each
    // heading renders as two lines (`\n<label>\n`); the chrome must reserve for that or the trailing
    // overflow indicator collides with the footer.
    const overview: DashOverview = {
      subjects: [0, 1].map((s) => ({
        id: `subject:s${s}`,
        label: `Subject ${s}`,
        tracks: Array.from({ length: 9 }, (_, n) => ({
          id: `track:s${s}-t${n}`,
          topic: `Group ${s} track ${n}`,
          concepts: 1,
          overall: 0.5,
          complete: false,
          due: 0,
        })),
      })),
      ungrouped: [],
    };
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(80, 24);
    const dash = new DashboardRenderable(
      renderer,
      overview,
      () => {},
      () => {},
    );
    renderer.root.add(dash);
    await renderOnce();
    // Select a row near the end so the window spans both groups AND both overflow indicators show.
    for (let n = 0; n < 16; n++) dash.onKeyDown?.(key("down"));
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("Group 1 track 7"); // selected row stays painted
    expect(frame).toContain("[↑↓] move   [enter] continue   [q] quit"); // footer not overwritten
  });

  // Track hygiene (live dogfood: 18 rows titled by raw shouted prompts, all "░░░░░ —"): legacy raw
  // prompts clean at display time, Tracks with no skill map show their size with ONE explainer line, and a
  // near-duplicate of an earlier row is marked "≈" (visible accretion, nothing hidden or reordered).
  test("raw legacy prompts render as clean titles; unmapped rows show size, not an empty bar", async () => {
    const overview: DashOverview = {
      subjects: [],
      ungrouped: [
        {
          id: "track:beyblade-1",
          topic: "ANIMATE A SPINNING BEYBLADE, T3 STYLE",
          concepts: 5,
          overall: undefined,
          complete: false,
          due: 0,
        },
        {
          id: "track:beyblade-2",
          topic: "spinning beyblade physics",
          concepts: 1,
          overall: undefined,
          complete: false,
          due: 0,
        },
      ],
    };
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(90, 16);
    const dash = new DashboardRenderable(
      renderer,
      overview,
      () => {},
      () => {},
    );
    renderer.root.add(dash);
    await renderOnce();
    const frame = captureCharFrame();
    // The shouted raw prompt reads as a clean title, and the raw prose is gone from the frame.
    expect(frame).toContain("Spinning beyblade");
    expect(frame).not.toContain("ANIMATE A SPINNING BEYBLADE");
    // The later near-duplicate row carries the "≈" mark and the footer explains it.
    expect(frame).toContain("≈ Spinning beyblade physics");
    expect(frame).toContain("≈ similar topic");
    // Unmapped rows show their size, the explainer shows ONCE, and no empty bar is painted.
    expect(frame).toContain("5 concepts");
    expect(frame).toContain("1 concept");
    expect(frame).toContain("tracks with no skill map show their size");
    expect(frame).not.toContain("░░░░░");
  });

  test("displayTitle mirrors the CLI's titleTrack (keep the duplicates in step)", () => {
    expect(displayTitle("ANIMATE A SPINNING BEYBLADE, T3 STYLE")).toBe("Spinning beyblade");
    expect(displayTitle("teach me binary search")).toBe("Binary search");
    expect(displayTitle("Rust Ownership")).toBe("Rust Ownership");
    expect(displayTitle("!!!")).toBe("Untitled");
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

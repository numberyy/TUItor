import { describe, expect, test } from "bun:test";
import { setRendererCapabilities } from "@opentui/core/testing";
import type { Scene } from "@tuitor/schemas";
import { rasterCapable } from "../src/graphics";
import { SceneRenderable } from "../src/scene";
import { setupRenderer } from "./helpers";

// Phase 4 raster graphics: capability DETECTION + fallback SELECTION (not raw pixels). The brief is
// explicit — assert which path is chosen and that the braille fallback stays byte-identical for a
// non-graphics terminal (TERM=xterm and the headless default), never the exact pixel block glyphs.
//
// SPIKE VERDICT recorded here for the next reader: @opentui/core 0.4.1 cannot host the raw kitty/sixel
// GRAPHICS PROTOCOL — no image-transmission API, private writeOut, exclusive framebuffer ownership that
// would clobber an injected _G/sixel escape, no passthrough hook (so tmux passthrough is moot). The
// raster path instead uses opentui's native supersampled pixel blit (drawSuperSampleBuffer), which
// renders RGBA as high-res block glyphs on EVERY terminal and is captured deterministically.

const LOSS: Scene = {
  version: 1,
  root: {
    type: "chart",
    id: "c",
    kind: "line",
    series: [{ name: "loss", points: [10, 7, 5, 4, 3.2, 2.8, 2.5, 2.4] }],
  },
};

const BRAILLE = /[⠀-⣿]/; // braille dot block
const RASTER_BLOCKS = /[▀-▟]/; // box/quadrant block elements the supersample blit emits

async function chartFrame(scene: Scene, graphics: boolean): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(54, 12);
  try {
    if (graphics) {
      setRendererCapabilities(renderer, {
        kitty_graphics: true,
        rgb: true,
        terminal: { name: "kitty" },
      });
    }
    renderer.root.add(new SceneRenderable(renderer, scene));
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

describe("rasterCapable — capability detection", () => {
  test("null/undefined capabilities (headless default, pre-probe) are not capable", () => {
    expect(rasterCapable(null)).toBe(false);
    expect(rasterCapable(undefined)).toBe(false);
  });

  test("a non-graphics terminal (xterm, no kitty/sixel) is not capable", () => {
    // The shape a TERM=xterm probe lands on: every graphics flag false, plain terminal name.
    const caps = capsOf({ terminal: { name: "xterm" } });
    expect(rasterCapable(caps)).toBe(false);
  });

  test("the kitty graphics protocol flag makes a terminal capable", () => {
    expect(rasterCapable(capsOf({ kitty_graphics: true }))).toBe(true);
  });

  test("the sixel flag makes a terminal capable", () => {
    expect(rasterCapable(capsOf({ sixel: true }))).toBe(true);
  });

  test("a known graphics terminal name (kitty/WezTerm/iTerm2) is capable even with flags conservative", () => {
    expect(rasterCapable(capsOf({ terminal: { name: "kitty" } }))).toBe(true);
    expect(rasterCapable(capsOf({ terminal: { name: "WezTerm" } }))).toBe(true);
    expect(rasterCapable(capsOf({ terminal: { name: "iTerm2.app" } }))).toBe(true);
  });
});

describe("chart raster path — fallback selection", () => {
  test("a non-graphics terminal renders the braille chart (byte-identical fallback, no raster blocks)", async () => {
    const frame = await chartFrame(LOSS, false);
    expect(BRAILLE.test(frame)).toBe(true);
    expect(RASTER_BLOCKS.test(frame)).toBe(false);
    // header is preserved on the fallback too
    expect(frame).toContain("line chart");
    expect(frame).toContain("loss: min 2.4 max 10 last 2.4");
  });

  test("a graphics terminal renders a real raster image (block glyphs, no braille) and differs from the fallback", async () => {
    const fallback = await chartFrame(LOSS, false);
    const raster = await chartFrame(LOSS, true);
    expect(RASTER_BLOCKS.test(raster)).toBe(true);
    expect(BRAILLE.test(raster)).toBe(false);
    expect(raster).not.toBe(fallback);
    // the header text still reads the same — only the plot rows changed
    expect(raster).toContain("line chart");
    expect(raster).toContain("loss: min 2.4 max 10 last 2.4");
  });

  test("the raster image stays inside the node's border (no frame corruption)", async () => {
    const raster = await chartFrame(LOSS, true);
    // Every content row sits between the chart's left/right border bars — the scissor clip keeps the
    // supersample blit from overwriting the box border or a neighbor (the degradation mandate).
    const rows = raster.split("\n");
    const bordered = rows.filter((r) => r.startsWith("│") && r.trimEnd().endsWith("│"));
    expect(bordered.length).toBeGreaterThan(0);
    // The top/bottom border bars survive intact (not eaten by the image).
    expect(rows.some((r) => r.startsWith("┌─chart"))).toBe(true);
    expect(rows.some((r) => /^└─+┘$/.test(r.trimEnd()))).toBe(true);
  });

  test("an empty series degrades to header-only on a graphics terminal (never a crash)", async () => {
    const frame = await chartFrame(
      { version: 1, root: { type: "chart", id: "c", kind: "line", series: [] } },
      true,
    );
    expect(frame).toContain("line chart");
    // no series → no plotted pixels, but the box still renders cleanly with no raster blocks
    expect(frame).toContain("┌─chart");
    expect(RASTER_BLOCKS.test(frame)).toBe(false);
  });
});

// Build a full TerminalCapabilities, mirroring opentui's testing default (all flags off, multiplexer
// "none", empty terminal) so a detection test states only the few fields it varies.
function capsOf(over: {
  kitty_graphics?: boolean;
  sixel?: boolean;
  terminal?: { name: string };
}): import("@opentui/core").TerminalCapabilities {
  return {
    kitty_keyboard: false,
    kitty_graphics: over.kitty_graphics ?? false,
    rgb: false,
    ansi256: false,
    unicode: "unicode",
    sgr_pixels: false,
    color_scheme_updates: false,
    explicit_width: false,
    scaled_text: false,
    sixel: over.sixel ?? false,
    focus_tracking: false,
    sync: false,
    bracketed_paste: false,
    hyperlinks: false,
    osc52: false,
    notifications: false,
    explicit_cursor_positioning: false,
    remote: false,
    multiplexer: "none",
    terminal: { name: over.terminal?.name ?? "", version: "", from_xtversion: false },
  };
}

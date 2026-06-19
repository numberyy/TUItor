import { describe, expect, test } from "bun:test";
import { setRendererCapabilities } from "@opentui/core/testing";
import type { Scene } from "@tuitor/schemas";
import { rasterCapable } from "../src/graphics";
import { SceneRenderable } from "../src/scene";
import { setupRenderer } from "./helpers";

// Phase 4 raster graphics: capability DETECTION + fallback SELECTION + tier glyphs + labeled axes. The
// brief is explicit — assert which path is chosen and that the braille fallback stays byte-identical for
// a non-graphics terminal (TERM=xterm and the headless default), never the exact pixel layout.
//
// The raw kitty/sixel GRAPHICS PROTOCOL is DEFERRED (ADR-0028), not impossible. Correcting the earlier
// in-code verdict: (1) `writeOut` is PUBLIC via `resolveRenderLib().writeOut(rendererPtr, …)`, not
// private. (2) The real blocker to hosting real images is that opentui stores ONE codepoint per cell
// (cannot carry kitty's Unicode-placeholder combining diacritics) AND has NO post-flush per-frame hook —
// NOT "an injected escape is clobbered by the next diff". The raster path instead uses OUR own JS
// rasterizer (sextant 2×3 default, quad 2×2 / octant flags via TUITOR_BLOCK_RES) — legacy-computing
// block glyphs with true fg+bg per cell, on EVERY terminal, captured deterministically. The caged
// real-image spike lives in kitty-spike.test.ts. See docs/adr/0028-defer-real-graphics-protocol-images.md.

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
// Block glyphs our rasterizer emits: quadrant Block Elements U+2580..U+259F PLUS the sextant
// Symbols-for-Legacy-Computing range U+1FB00..U+1FB3B (the default tier). Octant U+1CD00.. is a
// documented follow-up and only joins this range when that table ships.
const RASTER_BLOCKS = /[▀-▟\u{1FB00}-\u{1FB3B}]/u;
const QUADRANT_BLOCKS = /[\u{2580}-\u{259F}]/u; // the quad-tier downgrade glyphs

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
    // rasterizer's setCell writes from overwriting the box border or a neighbor (the degradation mandate).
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

  test("the default tier (sextant) renders Symbols-for-Legacy-Computing glyphs", async () => {
    const prev = process.env.TUITOR_BLOCK_RES;
    delete process.env.TUITOR_BLOCK_RES; // default → sextant
    try {
      const raster = await chartFrame(LOSS, true);
      expect(/[\u{1FB00}-\u{1FB3B}]/u.test(raster)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TUITOR_BLOCK_RES;
      else process.env.TUITOR_BLOCK_RES = prev;
    }
  });

  test("TUITOR_BLOCK_RES=quad downgrades to quadrant glyphs and stays inside the border", async () => {
    const prev = process.env.TUITOR_BLOCK_RES;
    process.env.TUITOR_BLOCK_RES = "quad";
    try {
      const raster = await chartFrame(LOSS, true);
      // quadrant-only: the quad table never emits a U+1FB00.. sextant glyph
      expect(QUADRANT_BLOCKS.test(raster)).toBe(true);
      expect(/[\u{1FB00}-\u{1FB3B}]/u.test(raster)).toBe(false);
      const rows = raster.split("\n");
      expect(rows.some((r) => r.startsWith("┌─chart"))).toBe(true);
      expect(rows.some((r) => /^└─+┘$/.test(r.trimEnd()))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TUITOR_BLOCK_RES;
      else process.env.TUITOR_BLOCK_RES = prev;
    }
  });

  test("the value gutter labels the data max at the top and min at the bottom of the plot", async () => {
    const raster = await chartFrame(LOSS, true);
    const rows = raster.split("\n");
    const plotRows = rows.filter((r) => RASTER_BLOCKS.test(r));
    expect(plotRows.length).toBeGreaterThan(0);
    const firstPlot = plotRows[0] ?? "";
    const lastPlot = plotRows[plotRows.length - 1] ?? "";
    // max (10) sits on the top plot row's gutter, min (2.4) on the bottom plot row's gutter
    expect(firstPlot).toContain("10");
    expect(lastPlot).toContain("2.4");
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

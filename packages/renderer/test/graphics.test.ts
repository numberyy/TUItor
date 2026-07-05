import { describe, expect, test } from "bun:test";
import { setRendererCapabilities } from "@opentui/core/testing";
import type { ChartNode, Scene } from "@tuitor/schemas";
import { OCTANT, plotChartRgba, rasterCapable } from "../src/graphics";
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
// Block glyphs our rasterizer emits: quadrant Block Elements U+2580..U+259F, the sextant
// Symbols-for-Legacy-Computing range U+1FB00..U+1FB3B (the default tier), and the octant tier's
// Unicode 16 set — the U+1CD00..U+1CDE5 run plus its reused-char strays (U+1CEA0..U+1CEAF corner
// octants, U+1FB82/U+1FB85 upper quarter blocks, U+1FBE6/U+1FBE7 middle quarter blocks; the
// U+2582/U+2586 lower quarter blocks sit inside the Block Elements range already).
const RASTER_BLOCKS =
  /[▀-▟\u{1FB00}-\u{1FB3B}\u{1CD00}-\u{1CDE5}\u{1CEA0}-\u{1CEAF}\u{1FB82}\u{1FB85}\u{1FBE6}\u{1FBE7}]/u;
const QUADRANT_BLOCKS = /[\u{2580}-\u{259F}]/u; // the quad-tier downgrade glyphs
// Octant-EXCLUSIVE glyphs — codepoints only the 2×4 tier can emit (sextant/quad tables never
// reference these ranges), so their presence proves the octant table drove the frame.
const OCTANT_ONLY = /[\u{1CD00}-\u{1CDE5}\u{1CEA0}-\u{1CEAF}\u{1FBE6}\u{1FBE7}]/u;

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

// Octant mask convention (matches the renderer's downsample loop): bit (row*2 + col) over the 2×4
// subgrid, top-left first — identical to Unicode's BLOCK OCTANT-<digits> numbering minus one, so a
// mask's set-bit list IS the digit list of the character name. The table is derived in graphics.ts;
// these tests pin the derivation against independently-known codepoints (verified vs Unicode 16 UCD).
describe("octant table — 2×4 mask→glyph mapping", () => {
  test("the contiguous U+1CD00.. run starts and ends on the right masks", () => {
    // 0x04 (octant 3 alone) is the lowest mask with no pre-existing glyph → the run's first char.
    expect(OCTANT[0x04]).toBe(0x1cd00); // BLOCK OCTANT-3
    // 0xFE (all but octant 1) is the highest non-exception mask → the run's last char.
    expect(OCTANT[0xfe]).toBe(0x1cde5); // BLOCK OCTANT-2345678
    // An interior spot-check: 0x07 = octants 1,2,3 — third char in the run (after 0x04, 0x06).
    expect(OCTANT[0x06]).toBe(0x1cd01); // BLOCK OCTANT-23
    expect(OCTANT[0x07]).toBe(0x1cd02); // BLOCK OCTANT-123
  });

  test("quadrant-representable masks reuse the Block Elements quadrant family, not run codepoints", () => {
    expect(OCTANT[0x00]).toBe(0x0020); // empty → space
    expect(OCTANT[0xff]).toBe(0x2588); // full → █
    expect(OCTANT[0x55]).toBe(0x258c); // left column → ▌
    expect(OCTANT[0xaa]).toBe(0x2590); // right column → ▐
    expect(OCTANT[0x0f]).toBe(0x2580); // top two rows → ▀
    expect(OCTANT[0xf0]).toBe(0x2584); // bottom two rows → ▄
    expect(OCTANT[0x05]).toBe(0x2598); // upper-left quadrant → ▘
    expect(OCTANT[0x5a]).toBe(0x259e); // upper-right + lower-left → ▞
    expect(OCTANT[0xf5]).toBe(0x2599); // all but upper-right → ▙
  });

  test("quarter-row, lone-corner, and middle-row exception masks reuse their existing glyphs", () => {
    // quarter rows (Block Elements + Symbols for Legacy Computing, Unicode 13)
    expect(OCTANT[0x03]).toBe(0x1fb82); // top row → UPPER ONE QUARTER BLOCK
    expect(OCTANT[0x3f]).toBe(0x1fb85); // top three rows → UPPER THREE QUARTERS BLOCK
    expect(OCTANT[0xc0]).toBe(0x2582); // bottom row → LOWER ONE QUARTER BLOCK ▂
    expect(OCTANT[0xfc]).toBe(0x2586); // bottom three rows → LOWER THREE QUARTERS BLOCK ▆
    // lone corner octants (parked at U+1CEA0.. after the main run)
    expect(OCTANT[0x01]).toBe(0x1cea8); // LEFT HALF UPPER ONE QUARTER BLOCK
    expect(OCTANT[0x02]).toBe(0x1ceab); // RIGHT HALF UPPER ONE QUARTER BLOCK
    expect(OCTANT[0x40]).toBe(0x1cea3); // LEFT HALF LOWER ONE QUARTER BLOCK
    expect(OCTANT[0x80]).toBe(0x1cea0); // RIGHT HALF LOWER ONE QUARTER BLOCK
    // lone middle-row pairs (Unicode 16 additions to the ORIGINAL legacy-computing block)
    expect(OCTANT[0x14]).toBe(0x1fbe6); // MIDDLE LEFT ONE QUARTER BLOCK
    expect(OCTANT[0x28]).toBe(0x1fbe7); // MIDDLE RIGHT ONE QUARTER BLOCK
  });

  test("the table is a bijection: 256 unique glyphs, exactly 230 from the octant run", () => {
    const all = Array.from(OCTANT);
    expect(all.length).toBe(256);
    expect(new Set(all).size).toBe(256);
    const inRun = all.filter((cp) => cp >= 0x1cd00 && cp <= 0x1cde5);
    expect(inRun.length).toBe(230); // 256 masks − 26 reused-char exceptions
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

  test("TUITOR_BLOCK_RES=octant renders true 2×4 octant glyphs and stays inside the border", async () => {
    const prev = process.env.TUITOR_BLOCK_RES;
    process.env.TUITOR_BLOCK_RES = "octant";
    try {
      const raster = await chartFrame(LOSS, true);
      // Glyphs only the octant table can emit prove the 2×4 tier drove the frame — this is the
      // regression guard against the old silent delegate-to-sextant behavior.
      expect(OCTANT_ONLY.test(raster)).toBe(true);
      expect(/[\u{1FB00}-\u{1FB3B}]/u.test(raster)).toBe(false); // no sextant glyphs
      const rows = raster.split("\n");
      expect(rows.some((r) => r.startsWith("┌─chart"))).toBe(true);
      expect(rows.some((r) => /^└─+┘$/.test(r.trimEnd()))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TUITOR_BLOCK_RES;
      else process.env.TUITOR_BLOCK_RES = prev;
    }
  });

  test("octant resolves more vertical detail than sextant on the same cell footprint", async () => {
    // Rasterizer-level: the same 4-cell-tall plot downsamples from 16 subpixel rows (2×4) vs
    // 12 (2×3), so the line stroke lands on strictly more distinct vertical positions.
    const node = LOSS.root as ChartNode;
    const rowsWithInk = (h: number): number => {
      const { rgba, width } = plotChartRgba(node, 52, h);
      const hit = new Set<number>();
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < width; x++) {
          if ((rgba[(y * width + x) * 4 + 3] ?? 0) > 0) {
            hit.add(y);
            break;
          }
        }
      }
      return hit.size;
    };
    expect(rowsWithInk(4 * 4)).toBeGreaterThan(rowsWithInk(4 * 3));
    // Frame-level golden: same chart, same footprint, different glyph detail — the two tiers must
    // not collapse to the same frame (they did under the old delegation, byte-identically).
    const prev = process.env.TUITOR_BLOCK_RES;
    try {
      process.env.TUITOR_BLOCK_RES = "octant";
      const octant = await chartFrame(LOSS, true);
      delete process.env.TUITOR_BLOCK_RES; // default → sextant
      const sextant = await chartFrame(LOSS, true);
      expect(octant).not.toBe(sextant);
      // identical header + border, so the delta is purely plot-glyph resolution
      expect(octant).toContain("loss: min 2.4 max 10 last 2.4");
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

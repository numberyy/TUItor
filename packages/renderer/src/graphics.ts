import {
  BoxRenderable,
  type OptimizedBuffer,
  type RenderContext,
  RGBA,
  type TerminalCapabilities,
} from "@opentui/core";
import type { ChartNode } from "@tuitor/schemas";
import { theme } from "./theme";

// In-terminal raster graphics for chart nodes (roadmap Phase 4 "Richer in-terminal only").
//
// The raw kitty/sixel GRAPHICS PROTOCOL is DEFERRED (ADR-0028) — not impossible, just a native
// opentui fork we are not taking yet. Correcting the earlier spike comment: (1) `writeOut` is
// PUBLIC via `resolveRenderLib().writeOut(rendererPtr, …)`, not private. (2) The real blocker to
// hosting real images is that opentui stores exactly ONE codepoint per cell (so a cell cannot
// carry kitty's Unicode-placeholder combining diacritics) AND has NO post-flush per-frame hook to
// re-emit an escape after each diff — NOT "an injected escape is clobbered by the next diff". The
// caged spike that exercises the protocol in a real kitty lives in `kitty-spike.ts`, off by default.
// Full proof + seams: docs/adr/0028-defer-real-graphics-protocol-images.md and
// docs/scratchpad/2026-06-16-graphics-protocol-feasibility.md.
//
// What this file ships instead is OUR OWN higher-resolution rasterizer (replacing opentui's native
// FIXED 2×2 quadrant blit): we downsample the plotted RGBA in JS and `setCell` a legacy-computing
// block glyph per cell, chosen from a verified codepoint table by an on/off subpixel mask, with a
// true fg+bg color per cell and a labeled value gutter. Resolution is TUITOR_BLOCK_RES =
// sextant (2×3, default) | quad (2×2, safe downgrade) | octant (2×4, highest — see TIER). It works
// on EVERY terminal including inside tmux (pure cells, no escapes) and is captured deterministically
// by captureCharFrame (glyphs, not raw bytes). A non-graphics terminal still takes the braille
// fallback in scene.ts, byte-identical.

const PLOT_W = 32; // cells — mirrors scene.ts CHART_WIDTH (total node width, gutter + plot)
const PLOT_H = 4; // cells — mirrors scene.ts CHART_HEIGHT
const GUTTER_W = 6; // left value-gutter cells (max top / min bottom + axis bar); plot = PLOT_W - GUTTER_W

// Per-tier subpixel grid + bit→glyph table. bit index = row-major over the sx*sy subgrid,
// weight = 1<<(r*sx + c): top-left=1, then left→right, top→bottom.
//
// QUADRANT 2×2 (16 entries; weights TL=1,TR=2,BL=4,BR=8). Block Elements are SCATTERED across
// U+2580..U+259F, not contiguous, so this is a literal lookup (verified by /tmp/quad.py).
const QUAD = Uint32Array.from([
  0x0020, 0x2598, 0x259d, 0x2580, 0x2596, 0x258c, 0x259e, 0x259b, 0x2597, 0x259a, 0x2590, 0x259c,
  0x2584, 0x2599, 0x259f, 0x2588,
]);

// SEXTANT 2×3 (64 entries; weights TL=1,TR=2,ML=4,MR=8,BL=16,BR=32). Unicode 13 "Symbols for Legacy
// Computing": U+1FB00..U+1FB3B are the 60 non-reserved combos in strict increasing-mask order, with 4
// reserved combos substituting existing glyphs — 0→space, 21→U+258C ▌, 42→U+2590 ▐, 63→U+2588 █.
// Precomputed literal (source of truth: /tmp/sextant.py) so it is auditable with zero startup cost.
const SEXTANT = Uint32Array.from([
  0x0020, 0x1fb00, 0x1fb01, 0x1fb02, 0x1fb03, 0x1fb04, 0x1fb05, 0x1fb06, 0x1fb07, 0x1fb08, 0x1fb09,
  0x1fb0a, 0x1fb0b, 0x1fb0c, 0x1fb0d, 0x1fb0e, 0x1fb0f, 0x1fb10, 0x1fb11, 0x1fb12, 0x1fb13, 0x258c,
  0x1fb14, 0x1fb15, 0x1fb16, 0x1fb17, 0x1fb18, 0x1fb19, 0x1fb1a, 0x1fb1b, 0x1fb1c, 0x1fb1d, 0x1fb1e,
  0x1fb1f, 0x1fb20, 0x1fb21, 0x1fb22, 0x1fb23, 0x1fb24, 0x1fb25, 0x1fb26, 0x1fb27, 0x2590, 0x1fb28,
  0x1fb29, 0x1fb2a, 0x1fb2b, 0x1fb2c, 0x1fb2d, 0x1fb2e, 0x1fb2f, 0x1fb30, 0x1fb31, 0x1fb32, 0x1fb33,
  0x1fb34, 0x1fb35, 0x1fb36, 0x1fb37, 0x1fb38, 0x1fb39, 0x1fb3a, 0x1fb3b, 0x2588,
]);

// OCTANT 2×4 (256 entries; weights TL=1,TR=2, then left→right top→bottom, to BR=128 — the same
// row-major bit order as QUAD/SEXTANT, which is exactly Unicode's octant numbering minus one).
// The earlier TODO here claimed the layout "cannot be reproduced confidently offline"; that was
// wrong — the UCD names pin it completely, and it has now been verified against Python 3.14's
// unicodedata (Unicode 16.0): every derived run codepoint carries the exact BLOCK OCTANT-<digits>
// name whose digit list IS the bit list of its mask, zero mismatches (re-verify anytime with a
// 10-line unicodedata.name() walk over U+1CD00..U+1CDE5 — Unicode names are immutable). The layout:
//   - Unicode 16 "Symbols for Legacy Computing Supplement" U+1CD00..U+1CDE5 holds the 230 combos
//     with no pre-existing glyph, in STRICT increasing-mask order (first: 0x04 BLOCK OCTANT-3,
//     last: 0xFE BLOCK OCTANT-2345678);
//   - the other 26 combos reuse existing characters and are NOT in the run:
//       · the 16 quadrant-representable masks (both octants of each 2×2 quadrant agree) reuse the
//         QUAD family above — space, ▘▝▀▖▌▞▛▗▚▐▜▄▙▟, █;
//       · 4 quarter-row masks: 0x03 → U+1FB82 UPPER ONE QUARTER BLOCK, 0x3F → U+1FB85 UPPER THREE
//         QUARTERS BLOCK, 0xC0 → U+2582 LOWER ONE QUARTER BLOCK, 0xFC → U+2586 LOWER THREE
//         QUARTERS BLOCK;
//       · 4 lone corner octants parked after the main run: 0x01 → U+1CEA8, 0x02 → U+1CEAB,
//         0x40 → U+1CEA3, 0x80 → U+1CEA0 (the "<side> HALF <upper|lower> ONE QUARTER BLOCK" strays);
//       · 2 lone middle-row octants: 0x14 → U+1FBE6 MIDDLE LEFT ONE QUARTER BLOCK, 0x28 → U+1FBE7
//         MIDDLE RIGHT ONE QUARTER BLOCK.
// Because the run is a plain increasing-mask walk over the non-exception masks, the table is
// DERIVED (seed the 26 exceptions, deal U+1CD00.. to every remaining mask in order) instead of
// hand-writing 256 literals — the SEXTANT "auditable literal" trade-off flips at this size, and
// the end-of-run assertion makes a drifted exception set impossible to ship silently. Exported
// for the glyph-mapping tests.
export const OCTANT: Uint32Array = (() => {
  const exceptions = new Map<number, number>([
    [0x03, 0x1fb82],
    [0x3f, 0x1fb85],
    [0xc0, 0x2582],
    [0xfc, 0x2586],
    [0x01, 0x1cea8],
    [0x02, 0x1ceab],
    [0x40, 0x1cea3],
    [0x80, 0x1cea0],
    [0x14, 0x1fbe6],
    [0x28, 0x1fbe7],
  ]);
  // Quadrant-representable masks reuse QUAD: octant bit pairs (0,2)=UL, (1,3)=UR, (4,6)=LL,
  // (5,7)=LR — a mask is representable iff each pair is both-on or both-off.
  for (let m = 0; m < 256; m++) {
    const ul = m & 0b0000_0101;
    const ur = m & 0b0000_1010;
    const ll = m & 0b0101_0000;
    const lr = m & 0b1010_0000;
    if (
      (ul === 0 || ul === 0b0000_0101) &&
      (ur === 0 || ur === 0b0000_1010) &&
      (ll === 0 || ll === 0b0101_0000) &&
      (lr === 0 || lr === 0b1010_0000)
    ) {
      exceptions.set(m, QUAD[(ul ? 1 : 0) | (ur ? 2 : 0) | (ll ? 4 : 0) | (lr ? 8 : 0)] ?? 0x20);
    }
  }
  const table = new Uint32Array(256);
  let cp = 0x1cd00;
  for (let mask = 0; mask < 256; mask++) {
    const reused = exceptions.get(mask);
    table[mask] = reused ?? cp++;
  }
  if (cp !== 0x1cde6) {
    // 26 exceptions + the 230-codepoint run must tile all 256 masks exactly. A miscount means the
    // exception set drifted, and every glyph after the drift point would be a FABRICATED codepoint —
    // failing loudly at module load beats silently rendering garbage (never-swallow-errors mandate).
    throw new Error(
      `octant table derivation consumed ${cp - 0x1cd00} run codepoints, expected 230 — exception set drifted`,
    );
  }
  return table;
})();

// TUITOR_BLOCK_RES tier. All three tables are verified against real Unicode data (QUAD/SEXTANT by
// the /tmp scripts noted above, OCTANT by the UCD-name check in its comment); the downsample loop
// below is fully parameterized by sx/sy, so a tier is just a subgrid shape plus its mask→glyph table.
const TIER = {
  quad: { sx: 2, sy: 2, table: QUAD },
  sextant: { sx: 2, sy: 3, table: SEXTANT },
  octant: { sx: 2, sy: 4, table: OCTANT },
} as const;

function blockRes(): keyof typeof TIER {
  const v = process.env.TUITOR_BLOCK_RES;
  return v === "octant" || v === "quad" ? v : "sextant";
}

// A terminal that can host real raster graphics. Honest about the layers: `kitty_graphics`/`sixel` are
// opentui's NATIVE-probed capability booleans (a true DA1/kitty query happened); the terminal-name
// check covers iTerm2 / WezTerm / kitty, which advertise graphics by name even when the boolean probe
// is conservative. `null` caps (the headless test renderer, or before the probe lands) → not capable,
// so the braille fallback is the default and the existing snapshots never move. This is the sole
// raster-vs-braille seam: scene.ts asks this, nothing sniffs TERM_PROGRAM by hand. (The TUITOR_BLOCK_RES
// resolution is chosen ONLY after this said yes; it never gates the raster-vs-braille decision.)
export function rasterCapable(caps: TerminalCapabilities | null | undefined): boolean {
  if (!caps) return false;
  if (caps.kitty_graphics || caps.sixel) return true;
  const name = caps.terminal?.name?.toLowerCase() ?? "";
  return name.includes("kitty") || name.includes("wezterm") || name.includes("iterm");
}

// The header lines drawn above the plot — identical wording to the braille chart's header so the two
// paths read the same: a "<kind> chart" line plus one min/max/last summary per series.
function headerLines(node: ChartNode): string[] {
  const lines = [`${node.kind} chart`];
  node.series.forEach((s, i) => {
    const name = s.name ?? `series ${i + 1}`;
    if (s.points.length === 0) {
      lines.push(`${name}: (no data)`);
      return;
    }
    const min = Math.min(...s.points);
    const max = Math.max(...s.points);
    const last = s.points[s.points.length - 1];
    lines.push(`${name}: min ${min} max ${max} last ${last}`);
  });
  return lines;
}

// Rasterize the chart's first series into an RGBA pixel buffer at the requested pixel resolution. Pure:
// the pixels are a function of the points alone (the interpreter owns every pixel, same discipline as
// the braille render). Line kind draws a connected stroke; bar kind draws filled columns. `w`/`h` are
// the downsample target (plotCells*sx by PLOT_H*sy) so the caller picks the tier; the put()/line/bar
// math is already parameterized by w/h. An empty series yields a transparent buffer (the header still
// reports "(no data)"), never a crash.
export function plotChartRgba(
  node: ChartNode,
  w: number,
  h: number,
): {
  rgba: Uint8Array;
  width: number;
  height: number;
} {
  const rgba = new Uint8Array(w * h * 4);
  const points = node.series[0]?.points ?? [];
  const accent = RGBA.fromHex(theme.accent);
  const [ar, ag, ab] = [
    Math.round(accent.r * 255),
    Math.round(accent.g * 255),
    Math.round(accent.b * 255),
  ];
  const put = (x: number, y: number): void => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const i = (y * w + x) * 4;
    rgba[i] = ar;
    rgba[i + 1] = ag;
    rgba[i + 2] = ab;
    rgba[i + 3] = 255;
  };
  if (points.length === 0) return { rgba, width: w, height: h };
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const yOf = (p: number): number => h - 1 - Math.round(((p - min) / span) * (h - 1));
  // bar: filled vertical columns. node.xLabels (per-bar category labels) are intentionally NOT drawn on
  // the raster tier — there is no spare row inside the fixed PLOT_W×(header+PLOT_H) footprint; the braille
  // fallback (scene.ts chartBarChunks) labels each bar per-row, and min/max/last sits in the shared header
  // for both tiers. Folding labels in here is a follow-up if bar categories prove load-bearing.
  if (node.kind === "bar") {
    const barMax = Math.max(...points, 0);
    const barSpan = barMax || 1;
    const colW = Math.max(1, Math.floor(w / points.length));
    points.forEach((p, i) => {
      const filled = Math.round((Math.max(p, 0) / barSpan) * h);
      const x0 = i * colW;
      for (let dx = 0; dx < colW - 1 && x0 + dx < w; dx++) {
        for (let dy = 0; dy < filled; dy++) put(x0 + dx, h - 1 - dy);
      }
    });
    return { rgba, width: w, height: h };
  }
  // line: plot each point and connect consecutive points with a straight segment (Bresenham-ish),
  // so the stroke reads as a continuous curve rather than disjoint dots.
  const xOf = (i: number): number =>
    points.length === 1 ? 0 : Math.round((i / (points.length - 1)) * (w - 1));
  let prevX = xOf(0);
  let prevY = yOf(points[0] ?? min);
  put(prevX, prevY);
  for (let i = 1; i < points.length; i++) {
    const x = xOf(i);
    const y = yOf(points[i] ?? min);
    const steps = Math.max(Math.abs(x - prevX), Math.abs(y - prevY), 1);
    for (let s = 1; s <= steps; s++) {
      put(
        Math.round(prevX + ((x - prevX) * s) / steps),
        Math.round(prevY + ((y - prevY) * s) / steps),
      );
    }
    prevX = x;
    prevY = y;
  }
  return { rgba, width: w, height: h };
}

// The neutral plot "field" drawn as every cell's background, so a partial cell's off-subpixels read as
// field and the cell carries a genuine fg(data)+bg(field) pair (the truecolor mandate). A fully-on cell
// uses the full-block glyph, so its fg fills the cell regardless of bg. Dim by design — captureCharFrame
// records glyphs, so this never moves a golden frame.
const FIELD = RGBA.fromInts(0x12, 0x12, 0x12, 255);

function fmtLabel(v: number): string {
  const s = Number.isInteger(v) ? String(v) : v.toFixed(1);
  return s.length > GUTTER_W - 1 ? s.slice(0, GUTTER_W - 1) : s;
}

// A chart rendered as a real raster image via OUR own JS rasterizer. Sized to the SAME cell footprint
// as the braille chart (header rows + PLOT_H), so swapping it in leaves the scene layout untouched.
// renderSelf draws the header rows, a left value-gutter (data max at the top plot row, data min at the
// bottom, an axis bar), then the downsampled glyph plot; all are a pure function of the data, so a frame
// is deterministic. Mounted only on a graphics-capable terminal — scene.ts keeps braille as the fallback.
export class RasterChartRenderable extends BoxRenderable {
  private readonly node: ChartNode;
  private readonly header: string[];

  constructor(ctx: RenderContext, node: ChartNode) {
    const header = headerLines(node);
    super(ctx, {
      id: `chart-raster-${node.id}`,
      width: PLOT_W,
      height: header.length + PLOT_H,
      flexShrink: 0,
    });
    this.node = node;
    this.header = header;
  }

  protected renderSelf(buffer: OptimizedBuffer): void {
    // Clip everything to the node's own rectangle. setCell writes raw cells and does NOT honor the
    // parent's clip on its own, so without this a mis-placed cell could overwrite the surrounding
    // border or a neighbor. The scissor keeps the plot strictly inside the PLOT_W×(header+PLOT_H)
    // footprint — the degradation mandate's "never corrupt the frame".
    buffer.pushScissorRect(this.x, this.y, this.width, this.height);
    const muted = RGBA.fromHex(theme.muted);
    const border = RGBA.fromHex(theme.border);
    this.header.forEach((line, i) => {
      buffer.drawText(line, this.x, this.y + i, muted);
    });

    const plotY0 = this.y + this.header.length;
    const plotX0 = this.x + GUTTER_W;
    const plotCellsW = PLOT_W - GUTTER_W;
    const points = this.node.series[0]?.points ?? [];

    // Left value-gutter: data max at the top plot row, data min at the bottom (right-aligned), plus a
    // vertical axis bar in the gutter's last column — the value scale lives ON the plot, not just the
    // header. An empty series skips the labels (header already says "(no data)").
    if (points.length > 0) {
      const max = Math.max(...points);
      const min = Math.min(...points);
      buffer.drawText(fmtLabel(max).padStart(GUTTER_W - 1), this.x, plotY0, muted);
      buffer.drawText(fmtLabel(min).padStart(GUTTER_W - 1), this.x, plotY0 + PLOT_H - 1, muted);
    }
    for (let r = 0; r < PLOT_H; r++) {
      buffer.drawText("│", this.x + GUTTER_W - 1, plotY0 + r, border);
    }

    // Downsample the plotted RGBA into glyph cells: one setCell per plot cell, glyph chosen from the
    // tier table by the on/off subpixel mask, fg = mean of the "on" subpixel colors (the accent, so an
    // antialiased/partial cell still carries the series color), bg = the neutral field.
    const { sx, sy, table } = TIER[blockRes()];
    const w = plotCellsW * sx;
    const h = PLOT_H * sy;
    const { rgba } = plotChartRgba(this.node, w, h);
    for (let cy = 0; cy < PLOT_H; cy++) {
      for (let cx = 0; cx < plotCellsW; cx++) {
        let mask = 0;
        let onR = 0;
        let onG = 0;
        let onB = 0;
        let onCount = 0;
        for (let r = 0; r < sy; r++) {
          for (let c = 0; c < sx; c++) {
            const i = ((cy * sy + r) * w + (cx * sx + c)) * 4;
            if ((rgba[i + 3] ?? 0) > 0) {
              mask |= 1 << (r * sx + c);
              onR += rgba[i] ?? 0;
              onG += rgba[i + 1] ?? 0;
              onB += rgba[i + 2] ?? 0;
              onCount++;
            }
          }
        }
        if (mask === 0) continue; // leave the cell as the box background (empty series → no blocks)
        const glyph = String.fromCodePoint(table[mask] ?? 0x20);
        const fg = RGBA.fromInts(
          Math.round(onR / onCount),
          Math.round(onG / onCount),
          Math.round(onB / onCount),
          255,
        );
        buffer.setCell(plotX0 + cx, plotY0 + cy, glyph, fg, FIELD);
      }
    }
    buffer.popScissorRect();
  }
}

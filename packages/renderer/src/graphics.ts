import { ptr } from "bun:ffi";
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
// SPIKE VERDICT (@opentui/core 0.4.1): the raw kitty/sixel GRAPHICS PROTOCOL is NOT hostable here.
// opentui detects `kitty_graphics`/`sixel` as capability booleans (native probe, exposed on
// `ctx.capabilities`) and recognizes kitty-graphics query responses, but ships NO image-transmission
// API, no image renderable, and a PRIVATE `writeOut` — and it owns the framebuffer exclusively,
// re-diffing cells every frame. Hand-injecting a `_G`/sixel escape over a reserved cell region would
// be clobbered by the next diff, and there is no passthrough hook to reserve a region (so the tmux
// passthrough question is moot — there is no foreign escape to pass through). Doing it anyway would
// mean reaching into opentui internals: exactly the fragile hack the brief says to refuse.
//
// What opentui DOES ship is a first-class native raster path: `OptimizedBuffer.drawSuperSampleBuffer`
// blits real RGBA pixels into the cell buffer as high-resolution block/quadrant glyphs (▄▀█). It
// integrates with the frame diff (no clobbering), works on EVERY terminal including TERM=xterm, and
// is captured deterministically by captureCharFrame (glyphs, not raw bytes). So the raster path here
// is a real plotted image rendered through that buffer — strictly richer than the braille dots — gated
// on a graphics-capable terminal, with the existing braille chart as the byte-identical fallback (the
// degradation ladder already in scene.ts). The gate is conservative: a non-graphics terminal (and the
// headless test renderer, whose `capabilities` default to null) always takes the braille path, so the
// existing golden frames stay byte-identical.

// Supersample resolution. opentui's drawSuperSampleBuffer maps 2 px → 1 cell in BOTH axes (2×2
// quadrant-block supersampling), so 2 px/cell each way makes the raster plot occupy EXACTLY the same
// cell footprint as the braille chart it replaces (PLOT_W×PLOT_H cells) — the surrounding scene layout
// is unchanged, and the image never bleeds past the node's rows.
const PX_PER_CELL = 2;
const PLOT_W = 32; // cells — mirrors scene.ts CHART_WIDTH
const PLOT_H = 4; // cells — mirrors scene.ts CHART_HEIGHT

// A terminal that can host real raster graphics. Honest about the layers: `kitty_graphics`/`sixel` are
// opentui's NATIVE-probed capability booleans (a true DA1/kitty query happened); the terminal-name
// check covers iTerm2 / WezTerm / kitty, which advertise graphics by name even when the boolean probe
// is conservative. `null` caps (the headless test renderer, or before the probe lands) → not capable,
// so the braille fallback is the default and the existing snapshots never move. This is the sole
// capability seam: scene.ts asks this, nothing sniffs TERM_PROGRAM by hand.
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

// Rasterize the chart's first series into an RGBA pixel buffer at supersample resolution. Pure: the
// pixels are a function of the points alone (the interpreter owns every pixel, same discipline as the
// braille render). Line kind draws a connected stroke; bar kind draws filled columns. An empty/flat
// series yields a transparent buffer (the header still reports "(no data)"), never a crash.
export function plotChartRgba(node: ChartNode): {
  rgba: Uint8Array;
  width: number;
  height: number;
} {
  const w = PLOT_W * PX_PER_CELL;
  const h = PLOT_H * PX_PER_CELL;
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

// A chart rendered as a real raster image via opentui's supersampled pixel blit. Sized to the SAME
// cell footprint as the braille chart (header rows + PLOT_H), so swapping it in leaves the scene layout
// untouched. renderSelf draws the header text rows, then blits the plotted image below them; both are a
// pure function of the data, so a frame is deterministic (no async layout pass). This is mounted only on
// a graphics-capable terminal — scene.ts keeps the braille TextRenderable as the fallback.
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
    // Clip everything to the node's own rectangle. drawSuperSampleBuffer writes raw cells and does
    // NOT honor the parent's clip on its own, so without this a mis-sized image could overwrite the
    // surrounding border or a neighboring widget. The scissor keeps the raster strictly inside the
    // PLOT_W×(header+PLOT_H) footprint — the degradation mandate's "never corrupt the frame".
    buffer.pushScissorRect(this.x, this.y, this.width, this.height);
    const muted = RGBA.fromHex(theme.muted);
    this.header.forEach((line, i) => {
      buffer.drawText(line, this.x, this.y + i, muted);
    });
    const { rgba, width } = plotChartRgba(this.node);
    // `ptr()` (bun:ffi) hands the native blit a real pointer to the pixel bytes — the same FFI
    // boundary opentui crosses internally. `rgba` stays referenced through the synchronous call, so
    // it cannot be collected mid-blit.
    buffer.drawSuperSampleBuffer(
      this.x,
      this.y + this.header.length,
      ptr(rgba),
      rgba.length,
      "rgba8unorm",
      width * 4,
    );
    buffer.popScissorRect();
  }
}

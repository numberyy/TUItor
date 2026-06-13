import type { CliRenderer, RGBA } from "@opentui/core";
import type { CellsDetail } from "@tuitor/schemas";

// Live-buffer serialization (v0.3 prereqs §3/§7; blocking-ambiguity #1). The live CliRenderer has no
// upstream "give me the screen as a grid" API the way the test renderer's captureCharFrame wraps one,
// but the underlying buffer it reads — `renderer.currentRenderBuffer` — is a real OptimizedBuffer on
// the live renderer too, and it exposes `getSpanLines()`: the painted screen as styled spans carrying
// each run's text + fg/bg. That is the hand-rolled serialization the roadmap names. We expand the spans
// into a row-major char-cell grid (CellsDetail) so the daemon's cells snapshot can round-trip it; the
// renderer owns this geometry and pushes it via requestCells. No daemon-side frame capture — the daemon
// never sits in the render loop (architecture invariant).
//
// The grid is the painted FRAME, so the renderer must have rendered at least once before serializing
// (the live host renders continuously; a test calls renderOnce first). An unpainted buffer yields an
// empty grid, which the bless render gate correctly reads as "drew nothing".

// RGBA → a "#rrggbb" hex string the CellsDetail Cell carries as data (the renderer's own color, as a
// portable string — no renderer types cross the wire). Built from the 0–255 int channels.
function hex(c: RGBA): string {
  const [r, g, b] = c.toInts();
  const h = (n: number) => n.toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

// Serialize the renderer's current painted frame into a row-major char-cell grid. Each styled span
// becomes one cell per character (a wide glyph is one cell here — the grid is character-major, matching
// the snapshot's "[[{char,fg,bg}]]" shape). Returns the grid for requestCells to push to the daemon.
export function serializeCells(renderer: CliRenderer): CellsDetail {
  const lines = renderer.currentRenderBuffer.getSpanLines();
  const rows = lines.map((line) => {
    const cells: CellsDetail["rows"][number] = [];
    for (const span of line.spans) {
      const fg = hex(span.fg);
      const bg = hex(span.bg);
      for (const ch of span.text) cells.push({ char: ch, fg, bg });
    }
    return cells;
  });
  return { rows };
}

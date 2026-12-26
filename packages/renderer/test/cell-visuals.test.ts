import { describe, expect, test } from "bun:test";
import type { Blocks, Graph, Plot } from "@tuitor/schemas";
import {
  renderBlocksTerminal,
  renderGraphTerminal,
  renderPictureTerminal,
  renderPlotTerminal,
} from "../src/cell-visuals";

const plain = (rows: { chunks: { text: string }[] }[]) =>
  rows.map((r) => r.chunks.map((c) => c.text).join("")).join("\n");

describe("native tmux Unicode visual renderers (zero blurry half-blocks)", () => {
  test("blocks renders crisp Unicode box-drawing with proportional spans, title, and links", () => {
    const blocks: Blocks = {
      kind: "blocks",
      title: "KV Memory Layout",
      caption: "Contiguous vs paged allocation",
      rows: [
        {
          label: "Contiguous",
          cells: [
            { text: "used 3", span: 2, tone: "good" },
            { text: "wasted tail", span: 4, tone: "bad" },
          ],
        },
        {
          label: "Paged",
          cells: [
            { text: "B0", span: 1, tone: "accent" },
            { text: "B1", span: 1, tone: "accent" },
          ],
        },
      ],
      links: [{ fromRow: 0, fromCell: 0, toRow: 1, toCell: 0, label: "paged" }],
    };
    const lines = renderBlocksTerminal(blocks, 76);
    const text = plain(lines);
    expect(text).toContain("KV Memory Layout");
    expect(text).toContain("┌");
    expect(text).toContain("┬");
    expect(text).toContain("┐");
    expect(text).toContain("used 3");
    expect(text).toContain("wasted tail");
    expect(text).toContain("Contiguous:used 3 ──▶ Paged:B0  (paged)");
    // Never emits half-block pixel blobs!
    expect(text).not.toMatch(/[▀-▟]/);
    // Fits within requested maxCols.
    for (const row of text.split("\n")) {
      expect(row.length).toBeLessThanOrEqual(80);
    }
  });

  test("blocks wraps 8-cell rows into multiple boxed strips in a 100-col window so zero labels truncate to P#…", () => {
    const blocks: Blocks = {
      kind: "blocks",
      caption: "8 physical KV pages",
      rows: [
        {
          label: "Physical Pool",
          cells: Array.from({ length: 8 }, (_, i) => ({ text: `P#${i} (16/16)`, tone: "accent" })),
        },
      ],
    };
    const text = plain(renderBlocksTerminal(blocks, 92));
    for (let i = 0; i < 8; i++) {
      expect(text).toContain(`P#${i} (16/16)`);
    }
    expect(text).not.toContain("P#…");
    for (const row of text.split("\n")) {
      expect(row.length).toBeLessThanOrEqual(92);
    }
  });

  test("graph renders chains horizontally, trees with Unicode connectors, and cycles as clean edges", () => {
    const chain: Graph = {
      kind: "graph",
      caption: "Pipeline",
      directed: true,
      nodes: ["Token", "Prefill", "Decode"],
      edges: [
        { from: 0, to: 1, label: "embed" },
        { from: 1, to: 2 },
      ],
    };
    const chainText = plain(renderGraphTerminal(chain, 80));
    expect(chainText).toContain("┌───────┐");
    expect(chainText).toContain("─[embed]─▶");
    expect(chainText).toContain("Decode");

    const tree: Graph = {
      kind: "graph",
      caption: "A search tree",
      directed: false,
      nodes: ["8", "3", "10"],
      edges: [
        { from: 0, to: 1 },
        { from: 0, to: 2 },
      ],
    };
    const treeText = plain(renderGraphTerminal(tree, 60));
    expect(treeText).toContain("│ 8 │");
    expect(treeText).toContain("├── [3]");
    expect(treeText).toContain("└── [10]");
    expect(treeText).not.toMatch(/[▀-▟]/);

    const cycle: Graph = {
      kind: "graph",
      caption: "Cycle",
      directed: true,
      nodes: ["A", "B"],
      edges: [
        { from: 0, to: 1, label: "go" },
        { from: 1, to: 0, label: "back" },
      ],
    };
    const cycleText = plain(renderGraphTerminal(cycle, 60));
    expect(cycleText).toContain("──▶ [B]  (go)");
    expect(cycleText).toContain("──▶ [A]  (back)");
  });

  test("plot renders a 2×4 Unicode Braille chart with axes, ticks, legend, and marks", () => {
    const plot: Plot = {
      kind: "plot",
      caption: "Memory vs seq len",
      x: "tokens",
      y: "GB",
      lines: [
        {
          label: "linear",
          points: [
            [0, 0],
            [10, 10],
          ],
        },
        {
          label: "paged",
          points: [
            [0, 0],
            [10, 4],
          ],
        },
      ],
      marks: [{ label: "OOM", at: [8, 8] }],
    };
    const text = plain(renderPlotTerminal(plot, 72));
    expect(text).toContain("GB");
    expect(text).toContain("━━ linear");
    expect(text).toContain("━━ paged");
    expect(text).toContain("└─");
    expect(text).toContain("tokens");
    expect(text).toContain("◆ OOM (8, 8)");
    // Uses Unicode Braille dots (U+2801..U+28FF), never coarse half-blocks.
    expect(text).toMatch(/[\u2801-\u28ff]/);
    expect(text).not.toMatch(/[▀-▟]/);
  });

  test("renderPictureTerminal returns undefined for formula and drawing", () => {
    expect(
      renderPictureTerminal({ kind: "formula", caption: "a/b", tex: "\\frac{a}{b}" }, 80),
    ).toBeUndefined();
    expect(
      renderPictureTerminal({ kind: "drawing", caption: "box", svg: "<rect/>" }, 80),
    ).toBeUndefined();
  });
});

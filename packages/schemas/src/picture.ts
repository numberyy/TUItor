import { z } from "zod";

// A visual of a lesson explanation or question. For plot, graph, blocks, and formula the tutor sends
// structured data and the app draws it; a drawing is the tutor's own SVG. Kept on the question/turn
// so re-tests and offline `tuitor review` render every picture verbatim.

const caption = z
  .string()
  .min(1)
  .max(160)
  .describe("one sentence: what the picture shows, without the answer");
const Label = z.string().min(1).max(30);
const Point = z.tuple([z.number(), z.number()]);

const Plot = z.object({
  kind: z.literal("plot"),
  caption,
  x: Label.optional().describe("the name of the x axis"),
  y: Label.optional().describe("the name of the y axis"),
  lines: z
    .array(
      z.object({
        label: Label.optional(),
        smooth: z.boolean().optional().describe("true: a curve through the points"),
        points: z.array(Point).min(2).max(15).describe("[x, y] pairs in drawing order"),
      }),
    )
    .min(1)
    .max(3),
  marks: z
    .array(z.object({ label: Label, at: Point }))
    .max(8)
    .optional()
    .describe("single points with a name"),
});
export type Plot = z.infer<typeof Plot>;

const NodeIndex = z.number().int().min(0);

const Graph = z.object({
  kind: z.literal("graph"),
  caption,
  directed: z.boolean().describe("true: the edges are arrows"),
  nodes: z.array(Label).min(2).max(16).describe("the text of each node"),
  edges: z
    .array(z.object({ from: NodeIndex, to: NodeIndex, label: Label.optional() }))
    .min(1)
    .max(20)
    .describe(
      "indexes into nodes; in a tree, from the parent to its children, left to right (label an only child left or right when that matters)",
    ),
});
export type Graph = z.infer<typeof Graph>;

const Drawing = z.object({
  kind: z.literal("drawing"),
  caption,
  svg: z
    .string()
    .min(1)
    .max(1000)
    .describe(
      "SVG shapes for a canvas of 640 x 400 on a dark background, without the svg element; text is light and 16 high unless you set it",
    ),
});
export type Drawing = z.infer<typeof Drawing>;

const Formula = z.object({
  kind: z.literal("formula"),
  caption: caption.describe(
    "the same formula as plain text, for a terminal with no pictures: x = (-b ± √(b² - 4ac)) / 2a",
  ),
  tex: z
    .string()
    .min(1)
    .max(300)
    .describe("the formula in TeX (amsmath), without $; use aligned for more than one line"),
});
export type Formula = z.infer<typeof Formula>;

export const BlockTone = z.enum(["accent", "good", "warn", "bad", "muted"]);
export type BlockTone = z.infer<typeof BlockTone>;

const BlockCell = z.object({
  text: z.string().min(1).max(32).describe("cell label, e.g. 'P#4 (16/16)' or 'wasted'"),
  span: z.number().int().min(1).max(12).optional().describe("relative width weight (default 1)"),
  tone: BlockTone.optional().describe("semantic highlight: accent, good, warn, bad, muted"),
});
export type BlockCell = z.infer<typeof BlockCell>;

const BlockRow = z.object({
  label: z.string().min(1).max(28).describe("row label, e.g. 'Contiguous' or 'Block Table'"),
  cells: z.array(BlockCell).min(1).max(12),
});
export type BlockRow = z.infer<typeof BlockRow>;

const BlockLink = z.object({
  fromRow: z.number().int().min(0),
  fromCell: z.number().int().min(0),
  toRow: z.number().int().min(0),
  toCell: z.number().int().min(0),
  label: z.string().min(1).max(20).optional(),
});
export type BlockLink = z.infer<typeof BlockLink>;

// Structured block/slab/table layout for memory maps, KV caches, page tables, tensors, arrays,
// buffers, and pipeline stages. Renders cleanly both as SVG/PNG and as crisp terminal cell boxes.
const Blocks = z.object({
  kind: z.literal("blocks"),
  caption,
  title: z.string().min(1).max(80).optional(),
  rows: z.array(BlockRow).min(1).max(6),
  links: z.array(BlockLink).max(10).optional(),
});
export type Blocks = z.infer<typeof Blocks>;

export const Picture = z.discriminatedUnion("kind", [Plot, Graph, Drawing, Formula, Blocks]);
export type Picture = z.infer<typeof Picture>;

// What a structured picture shows, in words: the tutor reads it in the state of the course, and
// terminals without graphics read it alongside the visual. A drawing and a formula have only their caption.
export function pictureData(p: Picture): string | undefined {
  if (p.kind === "drawing" || p.kind === "formula") return undefined;
  if (p.kind === "graph") {
    const arrow = p.directed ? "→" : "–";
    return p.edges
      .map((e) => {
        const label = e.label === undefined ? "" : ` (${e.label})`;
        return `${p.nodes[e.from]} ${arrow} ${p.nodes[e.to]}${label}`;
      })
      .join(", ");
  }
  if (p.kind === "blocks") {
    const rows = p.rows.map((r) => `${r.label}: [${r.cells.map((c) => c.text).join(" | ")}]`);
    const links = (p.links ?? []).map((l) => {
      const from = p.rows[l.fromRow]?.cells[l.fromCell]?.text ?? `${l.fromRow}:${l.fromCell}`;
      const to = p.rows[l.toRow]?.cells[l.toCell]?.text ?? `${l.toRow}:${l.toCell}`;
      return `${from} → ${to}${l.label ? ` (${l.label})` : ""}`;
    });
    return [...rows, ...links].join("; ");
  }
  const at = ([x, y]: [number, number]) => `(${x}, ${y})`;
  return [
    ...p.lines.map((l, i) => `${l.label ?? `line ${i + 1}`}: ${l.points.map(at).join(" ")}`),
    ...(p.marks ?? []).map((m) => `${m.label} at ${at(m.at)}`),
  ].join("; ");
}

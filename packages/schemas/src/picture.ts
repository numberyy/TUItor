import { z } from "zod";

// The picture of a question. For a plot, a graph and a formula the tutor sends only the data, and the app
// draws it; a drawing is the tutor's own SVG. The picture is part of the question, so a re-test and a review show
// it again. The limits are small because the learner waits while the tutor writes the picture.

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

export const Picture = z.discriminatedUnion("kind", [Plot, Graph, Drawing, Formula]);
export type Picture = z.infer<typeof Picture>;

// What a plot or a graph shows, in words: the tutor reads it in the state of the course, and the learner
// when the terminal cannot show a real picture. A drawing and a formula have only their caption.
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
  const at = ([x, y]: [number, number]) => `(${x}, ${y})`;
  return [
    ...p.lines.map((l, i) => `${l.label ?? `line ${i + 1}`}: ${l.points.map(at).join(" ")}`),
    ...(p.marks ?? []).map((m) => `${m.label} at ${at(m.at)}`),
  ].join("; ");
}

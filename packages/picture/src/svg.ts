import type { Blocks, BlockTone, Drawing, Formula, Graph, Picture, Plot } from "@tuitor/schemas";
import { formulaShapes } from "./formula";

// A picture as an SVG document. A plot and a graph are laid out here; a drawing is the tutor's own
// shapes on the same canvas; a formula has a canvas of its own size.

export type Colors = {
  bg: string;
  text: string;
  muted: string;
  border: string;
  accent: string;
  warn: string;
};

// The size is the canvas, on which the text is 16 high.
export type Svg = { svg: string; width: number; height: number };

export const FONT_FAMILY = "DejaVu Sans";
const FONT_SIZE = 16;
// A canvas this wide is 64 columns on the screen, so its text is about as high as the terminal's.
const WIDTH = 640;
const HEIGHT = 400;

export function pictureSvg(p: Picture, colors: Colors): Svg {
  switch (p.kind) {
    case "plot":
      return plotSvg(p, colors);
    case "graph":
      return graphSvg(p, colors);
    case "drawing":
      return drawingSvg(p, colors);
    case "formula":
      return formulaSvg(p, colors);
    case "blocks":
      return blocksSvg(p, colors);
  }
}

type Box = { x: number; y: number; width: number; height: number };

function canvas(view: Box, colors: Colors, shapes: string): Svg {
  const { x, y, width, height } = view;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${width} ${height}" width="${width}" height="${height}">` +
    `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${colors.bg}"/>` +
    `<g fill="${colors.text}" font-family="${FONT_FAMILY}" font-size="${FONT_SIZE}">${shapes}</g></svg>`;
  return { svg, width, height };
}

function drawingSvg(p: Drawing, colors: Colors): Svg {
  return canvas({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, colors, p.svg);
}

// The canvas of a formula has whole terminal cells (about 10 x 20), so that a small formula keeps its
// size on the screen.
function formulaSvg(p: Formula, colors: Colors): Svg {
  const shapes = formulaShapes(p.tex, colors.text);
  const width = Math.ceil(shapes.width / 10) * 10;
  const height = Math.ceil(shapes.height / 20) * 20;
  if (width > WIDTH || height > HEIGHT)
    throw new Error(
      `the formula is too large (${width} x ${height}, at most ${WIDTH} x ${HEIGHT}): make it shorter, or put it on more lines with \\begin{aligned}`,
    );
  return canvas({ x: 0, y: (shapes.height - height) / 2, width, height }, colors, shapes.svg);
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

function textAt(x: number, y: number, text: string, fill: string, anchor = "middle"): string {
  const safe = text.replace(/[&<>]/g, (c) => ESCAPES[c] ?? c);
  // y is the middle of the letters: the baseline is lower.
  return `<text x="${x}" y="${y + FONT_SIZE * 0.36}" fill="${fill}" text-anchor="${anchor}">${safe}</text>`;
}

// The room a text needs: wide letters fit too.
function textWidth(text: string): number {
  return text.length * 10;
}

function segment(a: Spot, b: Spot, stroke: string, width: number): string {
  return `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${stroke}" stroke-width="${width}"/>`;
}

type Spot = { x: number; y: number };

// --- A plot: axes with round numbers, the lines, a legend for named lines, and the marked points.

function plotSvg(p: Plot, colors: Colors): Svg {
  const strokes = [colors.accent, colors.warn, colors.text];
  const points = [...p.lines.flatMap((l) => l.points), ...(p.marks ?? []).map((m) => m.at)];
  const xs = axisOf(points.map(([x]) => x));
  const ys = axisOf(points.map(([, y]) => y));
  const named = p.lines.flatMap((l, i) => (l.label ? [{ label: l.label, i }] : []));
  const left = 24 + Math.max(...ys.ticks.map((t) => textWidth(String(t))));
  const top = 20 + (named.length > 0 ? 24 : 0) + (p.y ? 24 : 0);
  const right = WIDTH - 30;
  const bottom = HEIGHT - 34 - (p.x ? 24 : 0);
  const at = ([x, y]: [number, number]): Spot => ({
    x: round(left + ((x - xs.from) / (xs.to - xs.from)) * (right - left)),
    y: round(bottom - ((y - ys.from) / (ys.to - ys.from)) * (bottom - top)),
  });
  const shapes: string[] = [];
  for (const t of xs.ticks) {
    const { x } = at([t, ys.from]);
    shapes.push(segment({ x, y: top }, { x, y: bottom }, colors.border, t === 0 ? 2 : 0.5));
    shapes.push(textAt(x, bottom + 18, String(t), colors.muted));
  }
  for (const t of ys.ticks) {
    const { y } = at([xs.from, t]);
    shapes.push(segment({ x: left, y }, { x: right, y }, colors.border, t === 0 ? 2 : 0.5));
    shapes.push(textAt(left - 10, y, String(t), colors.muted, "end"));
  }
  shapes.push(segment({ x: left, y: bottom }, { x: right, y: bottom }, colors.muted, 1.5));
  shapes.push(segment({ x: left, y: top }, { x: left, y: bottom }, colors.muted, 1.5));
  if (p.x) shapes.push(textAt((left + right) / 2, HEIGHT - 14, p.x, colors.text));
  if (p.y) shapes.push(textAt(left, 16, p.y, colors.text, "start"));
  p.lines.forEach((l, i) => {
    const path = pathOf(l.points.map(at), l.smooth === true);
    shapes.push(
      `<path d="${path}" fill="none" stroke="${strokes[i]}" stroke-width="3" stroke-linejoin="round"/>`,
    );
  });
  let x = left + 10;
  for (const { label, i } of named) {
    const y = top - 16;
    shapes.push(segment({ x, y }, { x: x + 24, y }, strokes[i] ?? colors.text, 3));
    shapes.push(textAt(x + 32, y, label, colors.text, "start"));
    x += 56 + textWidth(label);
  }
  const trace = p.lines.flatMap((l) => traceOf(l.points.map(at)));
  for (const m of p.marks ?? []) {
    const spot = at(m.at);
    const { x, y } = freeCorner(spot, textWidth(m.label), trace, { left, right, top, bottom });
    shapes.push(`<circle cx="${spot.x}" cy="${spot.y}" r="6" fill="${colors.text}"/>`);
    const name = textAt(x, y, m.label, colors.text);
    shapes.push(`<g stroke="${colors.bg}" stroke-width="5" paint-order="stroke">${name}</g>`);
  }
  return canvas({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, colors, shapes.join(""));
}

type Frame = { left: number; right: number; top: number; bottom: number };

// The middle of the corner beside a point where its name covers the least of the lines.
function freeCorner(spot: Spot, width: number, trace: Spot[], frame: Frame): Spot {
  const corners = [
    [1, -1],
    [-1, -1],
    [1, 1],
    [-1, 1],
  ].map(([side = 1, up = 1]) => {
    const x = spot.x + side * (10 + width / 2);
    const y = spot.y + up * 16;
    const covered = trace.filter(
      (t) => Math.abs(t.x - x) < width / 2 && Math.abs(t.y - y) < FONT_SIZE / 2 + 2,
    ).length;
    const outside =
      x - width / 2 < frame.left ||
      x + width / 2 > frame.right ||
      y < frame.top ||
      y > frame.bottom;
    return { x, y, cost: covered + (outside ? 1000 : 0) };
  });
  return corners.reduce((best, c) => (c.cost < best.cost ? c : best));
}

// Spots close together along the line through these points.
function traceOf(spots: Spot[]): Spot[] {
  return spots.slice(1).flatMap((to, i) => {
    const from = spots[i] ?? to;
    const steps = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 4);
    return Array.from({ length: steps }, (_, k) => ({
      x: from.x + ((to.x - from.x) * k) / steps,
      y: from.y + ((to.y - from.y) * k) / steps,
    }));
  });
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

// An axis that holds all values: from one round number to another, with about five steps.
function axisOf(values: number[]): { from: number; to: number; ticks: number[] } {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const span = high - low || Math.abs(high) || 1;
  if (!Number.isFinite(span)) throw new Error("the numbers of the plot are too far apart");
  const power = 10 ** Math.floor(Math.log10(span / 5));
  const step = ([1, 2, 5].find((s) => s * power * 5 >= span) ?? 10) * power;
  const first = Math.floor(low / step);
  const last = Math.max(Math.ceil(high / step), first + 1);
  const ticks = Array.from({ length: last - first + 1 }, (_, i) =>
    Number(((first + i) * step).toPrecision(10)),
  );
  return { from: first * step, to: last * step, ticks };
}

// A path through the points; a smooth one bends so that each point has the direction of its neighbours.
function pathOf(spots: Spot[], smooth: boolean): string {
  const [start, ...rest] = spots;
  if (start === undefined) return "";
  let path = `M${start.x} ${start.y}`;
  rest.forEach((to, i) => {
    const from = spots[i] ?? start;
    if (!smooth) {
      path += `L${to.x} ${to.y}`;
      return;
    }
    const before = spots[i - 1] ?? from;
    const after = spots[i + 2] ?? to;
    const bend = (a: Spot, b: Spot, s: Spot, side: number) =>
      `${round(s.x + (side * (b.x - a.x)) / 6)} ${round(s.y + (side * (b.y - a.y)) / 6)}`;
    path += `C${bend(before, to, from, 1)} ${bend(from, after, to, -1)} ${to.x} ${to.y}`;
  });
  return path;
}

// --- A graph: a chain in a row, a tree from its root down, anything else on a ring.

type GraphNode = { label: string; x: number; y: number; half: number };

const NODE_HEIGHT = 36;
const GAP = 24;

function graphSvg(p: Graph, colors: Colors): Svg {
  const nodes = p.nodes.map((label) => ({
    label,
    x: 0,
    y: 0,
    half: Math.max(40, textWidth(label) + 20) / 2,
  }));
  const root = rootOf(p);
  if (root === undefined) placeRing(nodes);
  else if (p.nodes.every((_, i) => childrenOf(p, i).length < 2)) placeRow(p, nodes, root);
  else placeTree(p, nodes, root, 0, 0, 0);
  const edges = p.edges.flatMap((e) => edgeShape(p, e, nodes, colors) ?? []);
  const shapes = [
    ...edges.map((e) => e.line),
    ...labelBoxes(edges, nodes).map(
      ({ label, box }) =>
        `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" fill="${colors.bg}"/>` +
        textAt(box.x + box.width / 2, box.y + box.height / 2, label, colors.warn),
    ),
    ...nodes.map(
      (n) =>
        `<rect x="${n.x - n.half}" y="${n.y - NODE_HEIGHT / 2}" width="${n.half * 2}" height="${NODE_HEIGHT}" rx="8" fill="${colors.bg}" stroke="${colors.accent}" stroke-width="2"/>` +
        textAt(n.x, n.y, n.label, colors.text),
    ),
  ];
  return canvas(viewOf(p, nodes), colors, shapes.join(""));
}

function childrenOf(p: Graph, node: number): number[] {
  return p.edges.filter((e) => e.from === node).map((e) => e.to);
}

// The root when the edges make one tree from parents to children: every other node has one parent, and
// the root reaches them all.
function rootOf(p: Graph): number | undefined {
  if (p.edges.length !== p.nodes.length - 1) return undefined;
  const roots = p.nodes.flatMap((_, i) => (p.edges.some((e) => e.to === i) ? [] : [i]));
  const [root] = roots;
  if (root === undefined || roots.length > 1) return undefined;
  const seen = new Set([root]);
  for (const node of seen) for (const child of childrenOf(p, node)) seen.add(child);
  return seen.size === p.nodes.length ? root : undefined;
}

function placeRow(p: Graph, nodes: GraphNode[], root: number): void {
  let x = 0;
  for (let i: number | undefined = root; i !== undefined; i = childrenOf(p, i)[0]) {
    const node = nodes[i];
    if (node === undefined) return;
    node.x = x + node.half;
    const label = p.edges.find((e) => e.from === i)?.label ?? "";
    x += node.half * 2 + Math.max(48, textWidth(label) + 36);
  }
}

// Place a node over its children, from `left` to the right, in the middle of at least `room`. Returns
// the width that the branch takes.
function placeTree(
  p: Graph,
  nodes: GraphNode[],
  i: number,
  left: number,
  depth: number,
  room: number,
): number {
  const node = nodes[i];
  if (node === undefined) return 0;
  const edges = p.edges.filter((e) => e.from === i);
  const children = edges.map((e) => e.to);
  let width = 0;
  for (const e of edges) {
    // A label stands halfway to the child, where the edges are half as far apart as the children.
    const forLabel = textWidth(e.label ?? "") * 2;
    width += placeTree(p, nodes, e.to, left + width, depth + 1, forLabel) + GAP;
  }
  const own = node.half * 2;
  const branch = Math.max(width - GAP, own);
  const first = nodes[children[0] ?? i];
  const last = nodes[children.at(-1) ?? i];
  node.x = children.length > 0 && first && last ? (first.x + last.x) / 2 : left + own / 2;
  // A node wider than all its children stands over their left end: move the branch to the right.
  const over = left + node.half - node.x;
  shift(p, nodes, i, Math.max(over, 0) + Math.max(room - branch, 0) / 2);
  node.y = depth * 90;
  return Math.max(branch, room);
}

function shift(p: Graph, nodes: GraphNode[], i: number, by: number): void {
  const node = nodes[i];
  if (node === undefined) return;
  node.x += by;
  for (const child of childrenOf(p, i)) shift(p, nodes, child, by);
}

function placeRing(nodes: GraphNode[]): void {
  const around = nodes.reduce((sum, n) => sum + n.half * 2 + GAP, 0);
  const radius = Math.max(120, around / 5);
  nodes.forEach((node, i) => {
    const angle = (i / nodes.length) * 2 * Math.PI - Math.PI / 2;
    node.x = round(radius * 1.4 * Math.cos(angle));
    node.y = round(radius * Math.sin(angle));
  });
}

// An edge as drawn: `at` gives the spot at a part (0 to 1) of its line.
type EdgeShape = { line: string; label?: string; at: (part: number) => Spot };

// Where a label may stand on its edge: in the middle, else nearer to an end.
const LABEL_PARTS = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8];
const LINE_PARTS = Array.from({ length: 41 }, (_, i) => i / 40);

// A label goes to the first spot where it covers no other label, node or line (the diagonals of a square
// cross in the middle of both), or to the spot where it covers the least.
function labelBoxes(edges: EdgeShape[], nodes: GraphNode[]): { label: string; box: Box }[] {
  const taken = nodes.map((n) => ({
    x: n.x - n.half,
    y: n.y - NODE_HEIGHT / 2,
    width: n.half * 2,
    height: NODE_HEIGHT,
  }));
  const lines = edges.map((e) => LINE_PARTS.map(e.at));
  return edges.flatMap(({ label, at }, i) => {
    if (label === undefined) return [];
    const width = textWidth(label);
    const [first, ...others] = LABEL_PARTS.map((part) => {
      const { x, y } = at(part);
      const box = { x: x - width / 2, y: y - 11, width, height: 22 };
      const covered =
        taken.filter((t) => touch(box, t)).length +
        lines.filter((l, j) => j !== i && l.some((s) => touch(box, { ...s, width: 0, height: 0 })))
          .length;
      return { box, covered };
    });
    if (first === undefined) return [];
    const { box } = others.reduce((best, o) => (o.covered < best.covered ? o : best), first);
    taken.push(box);
    return [{ label, box }];
  });
}

function touch(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function edgeShape(
  p: Graph,
  edge: Graph["edges"][number],
  nodes: GraphNode[],
  colors: Colors,
): EdgeShape | undefined {
  const a = nodes[edge.from];
  const b = nodes[edge.to];
  if (a === undefined || b === undefined) return undefined;
  const label = edge.label === undefined ? {} : { label: edge.label };
  const line = (d: string) =>
    `<path d="${d}" fill="none" stroke="${colors.muted}" stroke-width="2"/>`;
  if (a === b) {
    const up = a.y > 0 ? 1 : -1;
    const y = a.y + (up * NODE_HEIGHT) / 2;
    const bend = y + up * LOOP;
    const end = { x: a.x + 14, y };
    return {
      line:
        line(`M${a.x - 14} ${y}C${a.x - 40} ${bend} ${a.x + 40} ${bend} ${end.x} ${end.y}`) +
        (p.directed ? arrow({ x: a.x + 24, y: bend }, end, colors) : ""),
      ...label,
      at: () => ({ x: a.x, y: y + up * LOOP * 0.75 }),
    };
  }
  // Two edges between the same nodes in both directions bend away from each other.
  const twin = p.edges.some((e) => e.from === edge.to && e.to === edge.from);
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  const off = twin ? 36 / length : 0;
  const middle = {
    x: (a.x + b.x) / 2 - (b.y - a.y) * off,
    y: (a.y + b.y) / 2 + (b.x - a.x) * off,
  };
  const start = borderOf(a, middle);
  const end = borderOf(b, middle);
  return {
    line:
      line(`M${start.x} ${start.y}Q${round(middle.x)} ${round(middle.y)} ${end.x} ${end.y}`) +
      (p.directed ? arrow(middle, end, colors) : ""),
    ...label,
    at: (t) => ({
      x: (1 - t) ** 2 * start.x + 2 * t * (1 - t) * middle.x + t ** 2 * end.x,
      y: (1 - t) ** 2 * start.y + 2 * t * (1 - t) * middle.y + t ** 2 * end.y,
    }),
  };
}

const LOOP = 50;

// Where a line from the middle of a node toward `to` leaves the node's box.
function borderOf(node: GraphNode, to: Spot): Spot {
  const dx = to.x - node.x;
  const dy = to.y - node.y;
  const part = Math.min(
    node.half / Math.max(Math.abs(dx), 0.01),
    NODE_HEIGHT / 2 / Math.max(Math.abs(dy), 0.01),
  );
  return { x: round(node.x + dx * part), y: round(node.y + dy * part) };
}

function arrow(from: Spot, to: Spot, colors: Colors): string {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const corner = (turn: number) =>
    `${round(to.x - 12 * Math.cos(angle + turn))},${round(to.y - 12 * Math.sin(angle + turn))}`;
  return `<polygon points="${to.x},${to.y} ${corner(0.45)} ${corner(-0.45)}" fill="${colors.muted}"/>`;
}

// The part of the plane that holds all nodes and their loops. A small graph stands in the middle of a
// canvas of the usual width, so its text is not larger than in another picture.
function viewOf(p: Graph, nodes: GraphNode[]): Box {
  const loops = p.edges.some((e) => e.from === e.to) ? LOOP : 0;
  const left = Math.min(...nodes.map((n) => n.x - n.half)) - GAP;
  const right = Math.max(...nodes.map((n) => n.x + n.half)) + GAP;
  const top = Math.min(...nodes.map((n) => n.y)) - NODE_HEIGHT / 2 - GAP - loops;
  const bottom = Math.max(...nodes.map((n) => n.y)) + NODE_HEIGHT / 2 + GAP + loops;
  const width = Math.max(WIDTH, right - left);
  return { x: (left + right - width) / 2, y: top, width, height: bottom - top };
}

// --- Blocks: labeled horizontal rows of proportioned cells with semantic highlights and optional
// mapping arrows (e.g. contiguous KV slab vs paged logical-to-physical block table).

function toneStroke(tone: BlockTone | undefined, colors: Colors): string {
  switch (tone) {
    case "accent":
      return colors.accent;
    case "warn":
      return colors.warn;
    case "good":
      return "#4ade80";
    case "bad":
      return "#f87171";
    default:
      return colors.border;
  }
}

function blocksSvg(p: Blocks, colors: Colors): Svg {
  const padX = 20;
  const padY = 18;
  const labelW = Math.min(200, Math.max(90, ...p.rows.map((r) => textWidth(r.label) + 16)));
  const cellH = 40;
  const rowGap = 24;
  const titleH = p.title ? 28 : 0;
  const cellsX = padX + labelW + 12;
  const cellsW = WIDTH - cellsX - padX;
  const totalH = Math.max(
    120,
    padY * 2 + titleH + p.rows.length * cellH + Math.max(0, p.rows.length - 1) * rowGap,
  );
  const shapes: string[] = [];
  if (p.title) {
    shapes.push(textAt(padX, padY + 10, p.title, colors.text, "start"));
  }
  type CellRect = { x: number; y: number; w: number; h: number };
  const rects: CellRect[][] = [];
  p.rows.forEach((row, rIdx) => {
    const y = padY + titleH + rIdx * (cellH + rowGap);
    shapes.push(textAt(padX + labelW - 6, y + cellH / 2, row.label, colors.muted, "end"));
    const totalSpan = row.cells.reduce((sum, c) => sum + (c.span ?? 1), 0);
    const gap = 4;
    const availW = Math.max(40, cellsW - gap * Math.max(0, row.cells.length - 1));
    let x = cellsX;
    const rowRects: CellRect[] = [];
    for (const cell of row.cells) {
      const w = round(((cell.span ?? 1) / totalSpan) * availW);
      const stroke = toneStroke(cell.tone, colors);
      const strokeW = cell.tone && cell.tone !== "muted" ? 2 : 1;
      const textFill = cell.tone === "muted" ? colors.muted : colors.text;
      shapes.push(
        `<rect x="${round(x)}" y="${y}" width="${w}" height="${cellH}" rx="6" fill="${colors.bg}" stroke="${stroke}" stroke-width="${strokeW}"/>`,
      );
      const maxChars = Math.max(3, Math.floor((w - 10) / 9.5));
      const shown =
        cell.text.length > maxChars ? `${cell.text.slice(0, maxChars - 1)}…` : cell.text;
      shapes.push(textAt(round(x + w / 2), y + cellH / 2, shown, textFill));
      rowRects.push({ x, y, w, h: cellH });
      x += w + gap;
    }
    rects.push(rowRects);
  });
  for (const link of p.links ?? []) {
    const from = rects[link.fromRow]?.[link.fromCell];
    const to = rects[link.toRow]?.[link.toCell];
    if (!from || !to) continue;
    const down = link.toRow >= link.fromRow;
    const start = { x: round(from.x + from.w / 2), y: down ? from.y + from.h : from.y };
    const end = { x: round(to.x + to.w / 2), y: down ? to.y : to.y + to.h };
    shapes.push(segment(start, end, colors.accent, 1.8));
    shapes.push(arrow(start, end, colors));
    if (link.label) {
      shapes.push(
        textAt(
          round((start.x + end.x) / 2 + 8),
          round((start.y + end.y) / 2),
          link.label,
          colors.accent,
          "start",
        ),
      );
    }
  }
  return canvas({ x: 0, y: 0, width: WIDTH, height: totalH }, colors, shapes.join(""));
}

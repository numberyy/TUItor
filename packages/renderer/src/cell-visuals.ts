import { bold, fg, StyledText, type TextChunk } from "@opentui/core";
import type { Blocks, BlockTone, Graph, Picture, Plot } from "@tuitor/schemas";
import { theme } from "./theme";

// Crisp, zero-dependency native Unicode truecolor visual renderers for `tmux`, SSH, and terminals
// without Kitty/Ghostty direct image graphics (`effectiveProtocol === "blocks"`). Replaces coarse
// unreadable half-block pixel blobs with legible Unicode box-drawing (`blocks`, `graph`) and
// 2×4 Unicode Braille charts (`plot`).

function toneColor(tone?: BlockTone): string {
  switch (tone) {
    case "accent":
      return theme.accent;
    case "good":
      return theme.correct;
    case "warn":
      return theme.warn;
    case "bad":
      return theme.wrong;
    case "muted":
      return theme.muted;
    default:
      return theme.text;
  }
}

function clampText(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  if (width === 1) return "…";
  return `${text.slice(0, width - 1)}…`;
}

function centerPad(text: string, width: number): string {
  const fit = clampText(text, width);
  const extra = Math.max(0, width - fit.length);
  const left = Math.floor(extra / 2);
  return `${" ".repeat(left)}${fit}${" ".repeat(extra - left)}`;
}

// Compute proportional inner widths for cells in a blocks row so the whole box fits within `avail`.
function cellWidths(cells: Blocks["rows"][number]["cells"], avail: number): number[] {
  const n = cells.length;
  // Overhead: outer left/right borders + (n - 1) dividers + 2 spaces padding per cell = 3n + 1.
  const innerBudget = Math.max(n * 3, avail - (n + 1) - n * 2);
  const spans = cells.map((c) => c.span ?? 1);
  const totalSpan = spans.reduce((s, v) => s + v, 0);
  const widths = cells.map((c, i) =>
    Math.max(
      3,
      Math.floor((innerBudget * (spans[i] ?? 1)) / totalSpan),
      Math.min(c.text.length, 16),
    ),
  );
  // Shrink widest cells first if total exceeds budget.
  let sum = widths.reduce((s, w) => s + w, 0);
  while (sum > innerBudget) {
    let widest = -1;
    for (let i = 0; i < widths.length; i++) {
      if ((widths[i] ?? 0) > 3 && (widest < 0 || (widths[i] ?? 0) > (widths[widest] ?? 0))) {
        widest = i;
      }
    }
    if (widest < 0) break;
    widths[widest] = (widths[widest] ?? 4) - 1;
    sum -= 1;
  }
  // Distribute leftover slack proportionally to larger spans so spans stay visually faithful.
  let leftover = Math.max(0, innerBudget - sum);
  while (leftover > 0) {
    let progressed = false;
    for (let i = 0; i < widths.length && leftover > 0; i++) {
      const add = Math.min(
        leftover,
        Math.max(1, Math.round((spans[i] ?? 1) / Math.max(1, totalSpan / n))),
      );
      widths[i] = (widths[i] ?? 3) + add;
      leftover -= add;
      progressed = true;
    }
    if (!progressed) break;
  }
  return widths;
}

// Split a row's cells into readable horizontal strips whenever putting all cells on one strip
// would squeeze labels down to unreadable stubs (e.g. 8 cells in a 100-col tmux window).
function wrapCellStrips(
  cells: Blocks["rows"][number]["cells"],
  avail: number,
): Blocks["rows"][number]["cells"][] {
  const strips: Blocks["rows"][number]["cells"][] = [];
  let current: Blocks["rows"][number]["cells"] = [];
  let used = 1; // outer right border
  for (const cell of cells) {
    const needed = Math.max(3, Math.min(cell.text.length, 24)) + 3; // │ + space + text + space
    if (current.length > 0 && used + needed > avail) {
      strips.push(current);
      current = [cell];
      used = 1 + needed;
    } else {
      current.push(cell);
      used += needed;
    }
  }
  if (current.length > 0) strips.push(current);
  return strips;
}

// --- Blocks diagram (memory slabs, paged KV blocks, page tables, tensors, pipelines) ------------

export function renderBlocksTerminal(p: Blocks, maxCols: number): StyledText[] {
  const width = Math.max(36, Math.min(maxCols, 108));
  const lines: StyledText[] = [];
  if (p.title) {
    lines.push(new StyledText([bold(fg(theme.accent)(clampText(p.title, width)))]));
  }
  const labelCol = Math.min(22, Math.max(6, ...p.rows.map((r) => r.label.length)));
  const boxAvail = Math.max(20, width - labelCol - 2);
  const blankLabel = " ".repeat(labelCol + 2);

  for (const row of p.rows) {
    const strips = wrapCellStrips(row.cells, boxAvail);
    strips.forEach((strip, stripIdx) => {
      const ws = cellWidths(strip, boxAvail);
      const topChunks: TextChunk[] = [fg(theme.muted)(blankLabel)];
      const midChunks: TextChunk[] = [
        fg(theme.muted)(
          stripIdx === 0 ? `${clampText(row.label, labelCol).padEnd(labelCol)}  ` : blankLabel,
        ),
      ];
      const botChunks: TextChunk[] = [fg(theme.muted)(blankLabel)];

      strip.forEach((cell, i) => {
        const w = ws[i] ?? 3;
        const color = toneColor(cell.tone);
        const borderColor = cell.tone && cell.tone !== "muted" ? color : theme.border;
        const seg = "─".repeat(w + 2);
        topChunks.push(fg(borderColor)(i === 0 ? `┌${seg}` : `┬${seg}`));
        if (i === strip.length - 1) topChunks.push(fg(borderColor)("┐"));

        midChunks.push(fg(borderColor)("│"));
        const label = ` ${centerPad(cell.text, w)} `;
        midChunks.push(
          cell.tone === "accent" || cell.tone === "bad" ? bold(fg(color)(label)) : fg(color)(label),
        );
        if (i === strip.length - 1) midChunks.push(fg(borderColor)("│"));

        botChunks.push(fg(borderColor)(i === 0 ? `└${seg}` : `┴${seg}`));
        if (i === strip.length - 1) botChunks.push(fg(borderColor)("┘"));
      });

      lines.push(new StyledText(topChunks), new StyledText(midChunks), new StyledText(botChunks));
    });
  }

  if (p.links && p.links.length > 0) {
    for (const l of p.links) {
      const fromCell = p.rows[l.fromRow]?.cells[l.fromCell]?.text;
      const toCell = p.rows[l.toRow]?.cells[l.toCell]?.text;
      if (!fromCell || !toCell) continue;
      const fromRowLabel = p.rows[l.fromRow]?.label ?? "";
      const toRowLabel = p.rows[l.toRow]?.label ?? "";
      const chunks: TextChunk[] = [
        fg(theme.muted)(`${" ".repeat(Math.min(labelCol, 4))}↳ `),
        fg(theme.text)(`${fromRowLabel}:${fromCell}`),
        fg(theme.warn)(" ──▶ "),
        fg(theme.text)(`${toRowLabel}:${toCell}`),
      ];
      if (l.label) chunks.push(fg(theme.warn)(`  (${l.label})`));
      lines.push(new StyledText(chunks));
    }
  }
  return lines;
}

// --- Graph diagram (chains, trees, DAGs, networks, state machines) ------------------------------

function treeRootOf(p: Graph): number | undefined {
  if (p.edges.length !== p.nodes.length - 1) return undefined;
  const roots = p.nodes.flatMap((_, i) => (p.edges.some((e) => e.to === i) ? [] : [i]));
  const [root] = roots;
  if (root === undefined || roots.length > 1) return undefined;
  const seen = new Set([root]);
  for (const node of seen) {
    for (const e of p.edges) if (e.from === node) seen.add(e.to);
  }
  return seen.size === p.nodes.length ? root : undefined;
}

export function renderGraphTerminal(p: Graph, maxCols: number): StyledText[] {
  const width = Math.max(32, Math.min(maxCols, 108));
  const arrow = p.directed ? " ──▶ " : " ─── ";
  const root = treeRootOf(p);

  // Case 1: Linear chain (every node has <= 1 child) that fits comfortably on one row.
  if (
    root !== undefined &&
    p.nodes.every((_, i) => p.edges.filter((e) => e.from === i).length <= 1)
  ) {
    const chain: { label: string; edgeLabel?: string }[] = [];
    let cur: number | undefined = root;
    while (cur !== undefined) {
      const edge = p.edges.find((e) => e.from === cur);
      chain.push({ label: p.nodes[cur] ?? "", edgeLabel: edge?.label });
      cur = edge?.to;
    }
    const totalLen = chain.reduce(
      (sum, item, i) =>
        sum +
        item.label.length +
        4 +
        (i < chain.length - 1 ? (item.edgeLabel ? item.edgeLabel.length + 7 : 5) : 0),
      0,
    );
    if (totalLen <= width) {
      const top: TextChunk[] = [];
      const mid: TextChunk[] = [];
      const bot: TextChunk[] = [];
      chain.forEach((item, i) => {
        const inner = item.label.length + 2;
        top.push(fg(theme.accent)(`┌${"─".repeat(inner)}┐`));
        mid.push(fg(theme.accent)("│ "), bold(fg(theme.text)(item.label)), fg(theme.accent)(" │"));
        bot.push(fg(theme.accent)(`└${"─".repeat(inner)}┘`));
        if (i < chain.length - 1) {
          const edgeTxt = item.edgeLabel
            ? p.directed
              ? `─[${item.edgeLabel}]─▶`
              : `─[${item.edgeLabel}]─`
            : arrow;
          const pad = " ".repeat(edgeTxt.length);
          top.push(fg(theme.muted)(pad));
          mid.push(fg(item.edgeLabel ? theme.warn : theme.muted)(edgeTxt));
          bot.push(fg(theme.muted)(pad));
        }
      });
      return [new StyledText(top), new StyledText(mid), new StyledText(bot)];
    }
  }

  // Case 2: Tree — crisp Unicode tree with boxed root and branch labels.
  if (root !== undefined) {
    const lines: StyledText[] = [];
    const rootLabel = p.nodes[root] ?? "";
    const rw = Math.min(rootLabel.length + 2, width - 2);
    lines.push(
      new StyledText([fg(theme.accent)(`┌${"─".repeat(rw)}┐`)]),
      new StyledText([
        fg(theme.accent)("│ "),
        bold(fg(theme.text)(clampText(rootLabel, rw - 2))),
        fg(theme.accent)(" │"),
      ]),
      new StyledText([fg(theme.accent)(`└${"─".repeat(rw)}┘`)]),
    );
    const visit = (node: number, prefix: string): void => {
      const kids = p.edges.filter((e) => e.from === node);
      kids.forEach((edge, idx) => {
        const isLast = idx === kids.length - 1;
        const branch = isLast ? "└── " : "├── ";
        const nextPrefix = `${prefix}${isLast ? "    " : "│   "}`;
        const chunks: TextChunk[] = [fg(theme.border)(`${prefix}${branch}`)];
        if (edge.label) {
          chunks.push(fg(theme.warn)(`[${edge.label}] `));
        }
        if (p.directed) chunks.push(fg(theme.muted)("▶ "));
        chunks.push(
          fg(theme.accent)("["),
          fg(theme.text)(p.nodes[edge.to] ?? ""),
          fg(theme.accent)("]"),
        );
        lines.push(new StyledText(chunks));
        visit(edge.to, nextPrefix);
      });
    };
    visit(root, " ");
    return lines;
  }

  // Case 3: General graph / DAG / cycle — aligned boxed node -> target rows.
  const lines: StyledText[] = [];
  const srcWidth = Math.min(24, Math.max(4, ...p.edges.map((e) => (p.nodes[e.from] ?? "").length)));
  for (const e of p.edges) {
    const from = clampText(p.nodes[e.from] ?? "", srcWidth).padEnd(srcWidth);
    const to = p.nodes[e.to] ?? "";
    const chunks: TextChunk[] = [
      fg(theme.accent)("["),
      fg(theme.text)(from),
      fg(theme.accent)("]"),
      fg(theme.muted)(p.directed ? " ──▶ " : " ─── "),
      fg(theme.accent)("["),
      fg(theme.text)(to),
      fg(theme.accent)("]"),
    ];
    if (e.label) chunks.push(fg(theme.warn)(`  (${e.label})`));
    lines.push(new StyledText(chunks));
  }
  return lines;
}

// --- Plot diagram (2×4 Unicode Braille subpixel chart with axes, ticks, legend, marks) ----------

// Braille dot bitmasks for (dx in 0..1, dy in 0..3) inside a single terminal cell (U+2800).
const BRAILLE_BIT = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
] as const;

function niceAxis(values: number[]): { from: number; to: number; ticks: number[] } {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const span = high - low || Math.abs(high) || 1;
  const power = 10 ** Math.floor(Math.log10(span / 4));
  const step = ([1, 2, 5].find((s) => s * power * 4 >= span) ?? 10) * power;
  const first = Math.floor(low / step);
  const last = Math.max(Math.ceil(high / step), first + 1);
  const ticks = Array.from({ length: last - first + 1 }, (_, i) =>
    Number(((first + i) * step).toPrecision(6)),
  );
  return { from: first * step, to: last * step, ticks };
}

function fmtTick(n: number): string {
  if (Math.abs(n) >= 10_000 || (n !== 0 && Math.abs(n) < 0.01)) return n.toExponential(1);
  return String(Number(n.toPrecision(5)));
}

export function renderPlotTerminal(p: Plot, maxCols: number): StyledText[] {
  const strokes = [theme.accent, theme.warn, theme.text];
  const allPoints = [...p.lines.flatMap((l) => l.points), ...(p.marks ?? []).map((m) => m.at)];
  if (allPoints.length === 0) return [];
  const xs = niceAxis(allPoints.map(([x]) => x));
  const ys = niceAxis(allPoints.map(([, y]) => y));

  const yLabels = [fmtTick(ys.to), fmtTick((ys.from + ys.to) / 2), fmtTick(ys.from)];
  const yPad = Math.max(4, ...yLabels.map((s) => s.length));
  const cols = Math.max(24, Math.min(60, maxCols - yPad - 4));
  const rows = 10;
  const pxW = cols * 2;
  const pxH = rows * 4;

  // Per-cell braille bitmask + winning series color index (0..2).
  const bits = Array.from({ length: rows }, () => new Uint8Array(cols));
  const series = Array.from({ length: rows }, () => new Int8Array(cols).fill(-1));

  const setDot = (px: number, py: number, sIdx: number): void => {
    const cx = Math.max(0, Math.min(pxW - 1, Math.round(px)));
    const cy = Math.max(0, Math.min(pxH - 1, Math.round(py)));
    const col = cx >> 1;
    const row = cy >> 2;
    const dx = cx & 1;
    const dy = cy & 3;
    const mask = BRAILLE_BIT[dy]?.[dx] ?? 0;
    const bRow = bits[row];
    const sRow = series[row];
    if (bRow && sRow) {
      bRow[col] = (bRow[col] ?? 0) | mask;
      if (sRow[col] === -1 || sIdx < (sRow[col] ?? 99)) sRow[col] = sIdx;
    }
  };

  const toPx = ([x, y]: [number, number]): [number, number] => [
    ((x - xs.from) / (xs.to - xs.from)) * (pxW - 1),
    (1 - (y - ys.from) / (ys.to - ys.from)) * (pxH - 1),
  ];

  // Rasterize each polyline onto the 2×4 braille subpixel grid.
  p.lines.forEach((line, sIdx) => {
    const pts = line.points.map(toPx);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      if (!a) continue;
      setDot(a[0], a[1], sIdx);
      const b = pts[i + 1];
      if (!b) continue;
      const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) * 1.5));
      for (let k = 1; k <= steps; k++) {
        setDot(a[0] + ((b[0] - a[0]) * k) / steps, a[1] + ((b[1] - a[1]) * k) / steps, sIdx);
      }
    }
  });

  // Mark cells for named marks.
  const markCell = new Map<string, string>();
  for (const m of p.marks ?? []) {
    const [px, py] = toPx(m.at);
    const col = Math.max(0, Math.min(cols - 1, Math.round(px) >> 1));
    const row = Math.max(0, Math.min(rows - 1, Math.round(py) >> 2));
    markCell.set(`${row}:${col}`, "◆");
  }

  const out: StyledText[] = [];
  // Optional Y-axis title & legend header.
  const headerChunks: TextChunk[] = [];
  if (p.y) headerChunks.push(fg(theme.muted)(`${p.y}  `));
  const named = p.lines.flatMap((l, i) => (l.label ? [{ label: l.label, i }] : []));
  for (const { label, i } of named) {
    headerChunks.push(fg(strokes[i] ?? theme.text)("━━ "), fg(theme.text)(`${label}   `));
  }
  if (headerChunks.length > 0) out.push(new StyledText(headerChunks));

  const midRow = Math.floor(rows / 2);
  for (let r = 0; r < rows; r++) {
    const yLabel =
      r === 0
        ? (yLabels[0] ?? "")
        : r === midRow
          ? (yLabels[1] ?? "")
          : r === rows - 1
            ? (yLabels[2] ?? "")
            : "";
    const chunks: TextChunk[] = [
      fg(theme.muted)(`${yLabel.padStart(yPad)} `),
      fg(theme.border)(r === 0 || r === midRow || r === rows - 1 ? "┤" : "│"),
    ];
    let runColor = "";
    let runText = "";
    const flushRun = () => {
      if (runText.length > 0) {
        chunks.push(fg(runColor || theme.border)(runText));
        runText = "";
      }
    };
    const bRow = bits[r];
    const sRow = series[r];
    for (let c = 0; c < cols; c++) {
      const mk = markCell.get(`${r}:${c}`);
      if (mk) {
        flushRun();
        chunks.push(bold(fg(theme.text)(mk)));
        continue;
      }
      const mask = bRow?.[c] ?? 0;
      const ch = mask === 0 ? " " : String.fromCharCode(0x2800 + mask);
      const colr = mask === 0 ? theme.border : (strokes[sRow?.[c] ?? 0] ?? theme.accent);
      if (colr !== runColor) {
        flushRun();
        runColor = colr;
      }
      runText += ch;
    }
    flushRun();
    out.push(new StyledText(chunks));
  }

  // X axis line + ticks.
  out.push(new StyledText([fg(theme.border)(`${" ".repeat(yPad + 1)}└${"─".repeat(cols)}`)]));
  const xLow = fmtTick(xs.from);
  const xMid = fmtTick((xs.from + xs.to) / 2);
  const xHigh = fmtTick(xs.to);
  const gap1 = Math.max(1, Math.floor(cols / 2) - xLow.length - Math.floor(xMid.length / 2));
  const gap2 = Math.max(1, cols - xLow.length - gap1 - xMid.length - xHigh.length);
  const xTickRow = `${" ".repeat(yPad + 2)}${xLow}${" ".repeat(gap1)}${xMid}${" ".repeat(gap2)}${xHigh}`;
  out.push(new StyledText([fg(theme.muted)(xTickRow)]));
  if (p.x) {
    const pad = " ".repeat(yPad + 2 + Math.max(0, Math.floor((cols - p.x.length) / 2)));
    out.push(new StyledText([fg(theme.muted)(`${pad}${p.x}`)]));
  }
  if (p.marks && p.marks.length > 0) {
    const markChunks: TextChunk[] = [fg(theme.muted)(`${" ".repeat(yPad + 2)}`)];
    for (const m of p.marks) {
      markChunks.push(
        bold(fg(theme.text)("◆ ")),
        fg(theme.text)(`${m.label} `),
        fg(theme.muted)(`(${m.at[0]}, ${m.at[1]})   `),
      );
    }
    out.push(new StyledText(markChunks));
  }
  return out;
}

// Dispatch helper: returns crisp native Unicode rows for `blocks`, `graph`, and `plot`, or
// undefined for `formula` (plain caption) and `drawing` (SVG raster fallback).
export function renderPictureTerminal(p: Picture, maxCols: number): StyledText[] | undefined {
  switch (p.kind) {
    case "blocks":
      return renderBlocksTerminal(p, maxCols);
    case "graph":
      return renderGraphTerminal(p, maxCols);
    case "plot":
      return renderPlotTerminal(p, maxCols);
    case "formula":
    case "drawing":
      return undefined;
  }
}

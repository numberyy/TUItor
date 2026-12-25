import { describe, expect, test } from "bun:test";
import type { Picture } from "@tuitor/schemas";
import { drawSvg, pictureSvg, refusePicture } from "../src/index";

// The picture of a question: the app draws a plot and a graph from the tutor's data, and checks and
// draws the tutor's own SVG.

const COLORS = {
  bg: "#101010",
  text: "#eeeeee",
  muted: "#999999",
  border: "#444444",
  accent: "#0000ff",
  warn: "#ffff00",
};
const caption = "c";
const plot = (over: object = {}): Picture => ({
  kind: "plot",
  caption,
  lines: [
    {
      points: [
        [0, 0],
        [4, 8],
      ],
    },
  ],
  ...over,
});
const graph = (nodes: string[], edges: [number, number, string?][], directed = true): Picture => ({
  kind: "graph",
  caption,
  directed,
  nodes,
  edges: edges.map(([from, to, label]) => ({ from, to, ...(label ? { label } : {}) })),
});
const drawing = (svg: string): Picture => ({ kind: "drawing", caption, svg });
const formula = (tex: string): Picture => ({ kind: "formula", caption, tex });
const blocks = (): Picture => ({
  kind: "blocks",
  caption,
  title: "KV Cache",
  rows: [
    {
      label: "Contiguous",
      cells: [
        { text: "used", span: 2, tone: "accent" },
        { text: "wasted", span: 2, tone: "bad" },
      ],
    },
    {
      label: "Paged",
      cells: [
        { text: "P#4", tone: "good" },
        { text: "P#7", tone: "good" },
      ],
    },
  ],
  links: [{ fromRow: 0, fromCell: 0, toRow: 1, toCell: 0, label: "map" }],
});

// Where each text stands in the SVG.
function places(p: Picture): Record<string, { x: number; y: number }> {
  const texts = pictureSvg(p, COLORS).svg.matchAll(/<text x="([^"]+)" y="([^"]+)"[^>]*>([^<]*)</g);
  return Object.fromEntries(
    [...texts].map(([, x, y, text]) => [text, { x: Number(x), y: Number(y) }]),
  );
}

describe("drawSvg", () => {
  test("each kind becomes an image of twice its canvas", () => {
    for (const p of [
      plot(),
      graph(["a", "b"], [[0, 1]]),
      blocks(),
      drawing('<circle cx="99" cy="99" r="9"/>'),
    ]) {
      const svg = pictureSvg(p, COLORS);
      const { pixels, width, height } = drawSvg(svg);
      expect([width, height]).toEqual([svg.width * 2, svg.height * 2]);
      expect(pixels.length).toBe(width * height * 4);
      expect(width).toBe(1280);
    }
  });

  test("the largest graph that the tutor may send is an image that opentui takes", () => {
    const label = (i: number) => `${i}`.padEnd(29, "w");
    const nodes = Array.from({ length: 16 }, (_, i) => label(i));
    const chain = nodes.slice(1).map((_, i): [number, number, string] => [i, i + 1, label(i)]);
    for (const edges of [chain, [...chain, [15, 0, label(0)] satisfies [number, number, string]]]) {
      const svg = pictureSvg(graph(nodes, edges), COLORS);
      expect(svg.width).toBeGreaterThan(1280);
      const { pixels, width, height } = drawSvg(svg);
      expect(width).toBe(1280);
      expect(pixels.length).toBe(1280 * height * 4);
    }
  });

  test("a label is drawn, mathematical signs too", () => {
    const pixels = (label: string) => {
      const p = drawing(`<rect width="9" height="9"/><text x="50" y="50">${label}</text>`);
      return drawSvg(pictureSvg(p, COLORS)).pixels;
    };
    expect(pixels("√θ ≤ ∞")).not.toEqual(pixels(" "));
    expect(pixels("√")).not.toEqual(pixels("∞"));
  });
});

describe("a graph's layout", () => {
  test("a tree stands from its root down, its children from left to right", () => {
    const at = places(
      graph(
        ["8", "3", "10", "1", "6"],
        [
          [0, 1],
          [0, 2],
          [1, 3],
          [1, 4],
        ],
      ),
    );
    expect(at["8"]?.y).toBeLessThan(at["3"]?.y ?? 0);
    expect(at["3"]?.y).toBe(at["10"]?.y ?? 0);
    expect(at["1"]?.x).toBeLessThan(at["6"]?.x ?? 0);
    expect(at["6"]?.x).toBeLessThan(at["10"]?.x ?? 0);
    expect(at["3"]?.x).toBe(((at["1"]?.x ?? 0) + (at["6"]?.x ?? 0)) / 2);
  });

  test("the labels of two branches do not touch", () => {
    const at = places(
      graph(
        ["4", "2", "6"],
        [
          [0, 1, "smaller"],
          [0, 2, "larger"],
        ],
      ),
    );
    expect((at.larger?.x ?? 0) - (at.smaller?.x ?? 0)).toBeGreaterThanOrEqual(65);
  });

  test("no label covers another label where edges cross", () => {
    const square: [number, number, string][] = [
      [0, 1, "1"],
      [1, 3, "9"],
      [0, 2, "3"],
      [2, 3, "2"],
    ];
    const all = ["p", "q", "r", "s", "t", "u"];
    const pairs = all.flatMap((_, a) =>
      all.slice(a + 1).map((_, b): [number, number, string] => [a, a + b + 1, `${a}${a + b + 1}`]),
    );
    for (const p of [graph(["S", "A", "B", "T"], square), graph(all, pairs)]) {
      const at = Object.entries(places(p));
      for (const [i, [name, a]] of at.entries())
        for (const [other, b] of at.slice(i + 1))
          expect([name, other, Math.abs(a.x - b.x) >= 14 || Math.abs(a.y - b.y) >= 20]).toEqual([
            name,
            other,
            true,
          ]);
    }
  });

  test("a chain is a row; a cycle, a loop and a second root stand on a ring", () => {
    const row = places(
      graph(
        ["a", "b", "c"],
        [
          [0, 1],
          [1, 2],
        ],
      ),
    );
    expect(new Set([row.a?.y, row.b?.y, row.c?.y]).size).toBe(1);
    for (const p of [
      graph(
        ["a", "b", "c"],
        [
          [0, 1],
          [1, 2],
          [2, 0],
        ],
      ),
      graph(
        ["a", "b", "c"],
        [
          [0, 1],
          [2, 2],
        ],
      ),
      graph(
        ["a", "b", "c"],
        [
          [0, 2],
          [1, 2],
        ],
      ),
      graph(
        ["a", "b", "c"],
        [
          [1, 2],
          [2, 1],
        ],
      ),
    ]) {
      const { a, b, c } = places(p);
      expect(a?.y).toBeLessThan(b?.y ?? 0);
      expect(b?.y).toBe(c?.y ?? 0);
      expect(refusePicture(p)).toBeUndefined();
    }
  });
});

describe("a plot's axes", () => {
  test("they go from one round number to another and hold every point and mark", () => {
    const at = places(plot({ marks: [{ label: "P", at: [5, -1] }] }));
    for (const tick of ["-2", "0", "2", "4", "6", "8"]) expect(at).toHaveProperty([tick]);
    expect(at).toHaveProperty("5");
  });

  test("equal, very large and very small values have axes too", () => {
    const line = (...points: [number, number][]) => plot({ lines: [{ points, smooth: true }] });
    for (const p of [
      line([0, 0], [0, 0]),
      line([1, 7], [2, 7]),
      line([-1e9, 1e9], [1e9, -1e9]),
      line([0, 1e-9], [1, 2e-9]),
    ]) {
      expect(pictureSvg(p, COLORS).svg).not.toMatch(/NaN|Infinity|undefined/);
      expect(refusePicture(p)).toBeUndefined();
    }
  });

  test("the name of a point does not stand on the line", () => {
    const named = (points: [number, number][]) =>
      places(plot({ lines: [{ points }], marks: [{ label: "P", at: [2, 4] }] }));
    const rising = named([
      [0, 0],
      [4, 8],
    ]);
    const falling = named([
      [0, 8],
      [4, 0],
    ]);
    // The point stands halfway between the ticks 1 and 3 of the x axis.
    const point = ((rising["1"]?.x ?? 0) + (rising["3"]?.x ?? 0)) / 2;
    expect(rising.P?.x).toBeLessThan(point);
    expect(falling.P?.x).toBeGreaterThan(point);
  });
});

describe("a formula", () => {
  test("its canvas is as large as the formula, in whole terminal cells", () => {
    const size = (tex: string) => {
      expect(refusePicture(formula(tex))).toBeUndefined();
      const { width, height } = pictureSvg(formula(tex), COLORS);
      return [width, height];
    };
    expect(size("x^2")).toEqual([30, 20]);
    expect(size("\\frac{a}{b}")).toEqual([20, 40]);
    expect(size("\\text{скорость} = \\frac{\\Delta x}{\\Delta t}")).toEqual([160, 60]);
  });

  test("the tutor learns why its TeX was refused", () => {
    for (const [tex, why] of [
      ["\\frac{a", "Missing close brace"],
      ["\\href{http://a}{b}", "Undefined control sequence \\href"],
      ["\\rule{9999em}{9999em}", "too large"],
      ["$x$", "without $ signs"],
      ["\\quad", "shows nothing"],
    ] as const)
      expect(refusePicture(formula(tex))).toContain(why);
    expect(refusePicture(formula("\\text{5 \\$}"))).toBeUndefined();
  });
});

describe("refusePicture — what the tutor is told when the app cannot show its picture", () => {
  test("a plain drawing passes, also inside an svg element", () => {
    const shapes = '<g stroke="white"><path d="M9 9L99 99"/></g><text x="9" y="50">a</text>';
    expect(refusePicture(drawing(shapes))).toBeUndefined();
    expect(refusePicture(drawing(`<svg viewBox="0 0 640 400">${shapes}</svg>`))).toBeUndefined();
  });

  test("broken SVG, an empty canvas, an unknown node and letters with no font are named", () => {
    const points: [number, number][] = [
      [0, -1e308],
      [1, 1e308],
    ];
    expect(refusePicture(plot({ lines: [{ points }] }))).toContain("too far apart");
    expect(refusePicture(drawing('<circle cx="9"'))).toContain("cannot draw the picture: SVG");
    expect(refusePicture(drawing('<path d="M0 0 L zz" stroke="red"/>'))).toContain("shows nothing");
    expect(refusePicture(graph(["a", "b"], [[0, 2]]))).toContain("edge 0 -> 2 names a node");
    expect(refusePicture(graph(["a", "नमस्ते"], [[0, 1]]))).toContain(
      "only Latin, Greek and Cyrillic",
    );
  });

  test("only shapes: no image, style, script, reuse or document type", () => {
    for (const part of [
      '<image href="file:///etc/passwd" width="9" height="9"/>',
      "<style>text{fill:red}</style>",
      "<script>1</script>",
      '<use href="#a"/>',
      '<!DOCTYPE svg [<!ENTITY a "b">]>',
    ])
      expect(refusePicture(drawing(part))).toContain("only these elements");
  });
});

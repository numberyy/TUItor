import { fileURLToPath } from "node:url";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import type { Picture } from "@tuitor/schemas";
import { type Colors, FONT_FAMILY, pictureSvg, type Svg } from "./svg";

export { pictureSvg };

// Draws the picture of a question. The library that draws (resvg) runs in WebAssembly: it cannot read a
// file or reach the network, so a drawing that the tutor wrote cannot either. The font comes with the
// app, so a picture is the same on each machine.

async function asset(name: string): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(fileURLToPath(import.meta.resolve(name))).arrayBuffer());
}

const [wasm, font] = await Promise.all([
  asset("@resvg/resvg-wasm/index_bg.wasm"),
  asset("dejavu-fonts-ttf/ttf/DejaVuSans.ttf"),
]);
await initWasm(wasm as BufferSource);

// Twice the canvas, for screens with a high resolution. The canvas of a large graph is wider than the
// screen shows, and opentui refuses an image that is too large.
const SCALE = 2;
const MAX_PIXELS = 1280;

// The pixels are in RGBA.
export function drawSvg({ svg, width }: Svg): Pixels {
  return render(svg, Math.min(SCALE, MAX_PIXELS / width));
}

type Pixels = { pixels: Uint8Array; width: number; height: number };

// WebAssembly keeps its memory until it is told to free it.
function render(svg: string, scale: number): Pixels {
  const tree = new Resvg(svg, {
    fitTo: { mode: "zoom", value: scale },
    font: { fontBuffers: [font], defaultFontFamily: FONT_FAMILY },
  });
  const image = tree.render();
  const { pixels, width, height } = image;
  image.free();
  tree.free();
  return { pixels, width, height };
}

// The shapes a drawing may use. The library leaves out what it does not know or cannot load, with no
// error, so another element would be missing from the picture.
const SHAPES = new Set(
  "svg g defs marker path line polyline polygon rect circle ellipse text tspan".split(" "),
);
// The letters that the font has.
const LETTERS = /^[\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}\p{sc=Common}\p{sc=Inherited}]*$/u;

const PLAIN: Colors = {
  bg: "#000000",
  text: "#ffffff",
  muted: "#ffffff",
  border: "#ffffff",
  accent: "#ffffff",
  warn: "#ffffff",
};

// Why the app cannot show this picture, or undefined when it can. It draws the picture once, small.
export function refusePicture(p: Picture): string | undefined {
  if (!LETTERS.test(JSON.stringify(p)))
    return "a picture can have only Latin, Greek and Cyrillic letters and symbols: use such labels, or ask with no picture";
  if (p.kind === "graph") {
    const missing = p.edges.find((e) => Math.max(e.from, e.to) >= p.nodes.length);
    if (missing !== undefined)
      return `the picture's edge ${missing.from} -> ${missing.to} names a node that is not there (the first node is 0, the last is ${p.nodes.length - 1})`;
  }
  if (p.kind === "blocks") {
    for (const l of p.links ?? []) {
      const fromRow = p.rows[l.fromRow];
      const toRow = p.rows[l.toRow];
      if (!fromRow?.cells[l.fromCell] || !toRow?.cells[l.toCell]) {
        return `the blocks link (${l.fromRow}:${l.fromCell} -> ${l.toRow}:${l.toCell}) points outside the declared rows/cells`;
      }
    }
  }
  if (p.kind === "drawing") {
    const other = [...p.svg.matchAll(/<\/?([^\s/>]*)/g)].find((m) => !SHAPES.has(m[1] ?? ""));
    if (other !== undefined)
      return `the drawing can use only these elements: ${[...SHAPES].join(", ")} (it has "${other[0]}")`;
  }
  try {
    const { pixels } = render(pictureSvg(p, PLAIN).svg, 0.5);
    if (pixels.every((value, i) => i % 4 === 3 || value === pixels[i % 4]))
      return "the picture shows nothing: no shape is on its canvas (640 x 400 for a drawing)";
  } catch (e) {
    return `the app cannot draw the picture: ${(e as Error).message.replaceAll("\n", " ")}`;
  }
  return undefined;
}

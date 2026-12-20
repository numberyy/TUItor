// A formula as SVG shapes. MathJax reads the tutor's TeX and gives the outline of each letter, so no
// math font is needed. Only the base and amsmath commands exist: none can load a file, make a link or
// define a new command.

// The size of one em on the canvas: the small letters are then as high as the other text of a picture.
const EM = 20;

let toSvg: ((tex: string) => string) | undefined;

// MathJax is loaded with the first formula, because each `tuitor` command loads this package.
function load(): (tex: string) => string {
  const { mathjax } = require("mathjax-full/js/mathjax.js");
  const { TeX } = require("mathjax-full/js/input/tex.js");
  const { SVG } = require("mathjax-full/js/output/svg.js");
  const { liteAdaptor } = require("mathjax-full/js/adaptors/liteAdaptor.js");
  const { RegisterHTMLHandler } = require("mathjax-full/js/handlers/html.js");
  require("mathjax-full/js/input/tex/ams/AmsConfiguration.js");
  const adaptor = liteAdaptor();
  RegisterHTMLHandler(adaptor);
  const page = mathjax.document("", {
    InputJax: new TeX({
      packages: ["base", "ams"],
      formatError: (_: unknown, e: Error) => {
        throw e;
      },
    }),
    OutputJax: new SVG({ fontCache: "none" }),
  });
  return (tex) => adaptor.innerHTML(page.convert(tex, { display: true }));
}

export function formulaShapes(
  tex: string,
  color: string,
): { svg: string; width: number; height: number } {
  if (/(^|[^\\])\$/.test(tex)) throw new Error("write the formula without $ signs");
  toSvg ??= load();
  const svg = toSvg(tex);
  const [, , w = 0, h = 0] = (/viewBox="([^"]+)"/.exec(svg)?.[1] ?? "").split(" ").map(Number);
  if (!(w > 0 && h > 0)) throw new Error("the formula shows nothing");
  const width = (w / 1000) * EM;
  const height = (h / 1000) * EM;
  return {
    svg: svg
      .replace(/ width="[^"]+" height="[^"]+"/, ` width="${width}" height="${height}"`)
      .replaceAll("currentColor", color),
    width,
    height,
  };
}

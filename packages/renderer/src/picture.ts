import {
  BoxRenderable,
  CliRenderEvents,
  type CliRenderer,
  ImageRenderable,
  NativeImage,
  RenderableEvents,
  TextRenderable,
} from "@opentui/core";
import { drawSvg, pictureSvg } from "@tuitor/picture";
import { type Picture, pictureData } from "@tuitor/schemas";
import { renderPictureTerminal } from "./cell-visuals";
import { muted, prose, theme } from "./theme";

// The picture of a question or explanation, with its caption. A terminal that shows real pictures
// (kitty, Ghostty direct) gets the crisp resvg-wasm PNG image. In tmux, SSH, or standard terminals
// (`effectiveProtocol === "blocks"`), structured diagrams (`blocks`, `graph`, `plot`) render as
// crisp native Unicode box-drawing and 2×4 Braille charts instead of blurry half-block pixel blobs,
// and `formula` renders as clean text. `drawing` (raw SVG) keeps the ImageRenderable fallback.

// The part of a picture's canvas that one column shows: its letters are then about as high as the
// terminal's. A larger canvas is made smaller to fit.
const COLUMN = 10;
const MAX_COLUMNS = 76;
// The part of the window's height that a picture may take, so that its question stays on the screen.
const MAX_HEIGHT = 0.5;

export function pictureView(renderer: CliRenderer, picture: Picture): BoxRenderable {
  const box = new BoxRenderable(renderer, { flexDirection: "column" });
  const image = new ImageRenderable(renderer, { height: 0, maxWidth: "100%", flexShrink: 0 });
  const nativeBox = new BoxRenderable(renderer, {
    flexDirection: "column",
    width: "100%",
    flexShrink: 0,
    visible: false,
  });
  const caption = new TextRenderable(renderer, { wrapMode: "word", flexShrink: 0 });
  box.add(image);
  box.add(nativeBox);
  box.add(caption);

  const fail = (e: unknown): void => {
    const why = e instanceof Error ? e.message : String(e);
    caption.visible = true;
    caption.content = prose(`The picture could not be drawn: ${why}`, false, theme.wrong);
  };
  image.onError = fail;

  let size: { width: number; height: number } | undefined;
  let lastNativeCols = -1;

  const paintNative = (maxCols: number): void => {
    if (maxCols === lastNativeCols && nativeBox.getChildren().length > 0) return;
    lastNativeCols = maxCols;
    for (const child of nativeBox.getChildren()) {
      nativeBox.remove(child);
      child.destroyRecursively();
    }
    const rows = renderPictureTerminal(picture, maxCols);
    if (!rows) return;
    for (const line of rows) {
      nativeBox.add(
        new TextRenderable(renderer, {
          wrapMode: "none",
          flexShrink: 0,
          content: line,
        }),
      );
    }
  };

  const fit = (): void => {
    const blocks = image.effectiveProtocol === "blocks";
    const usesNative =
      blocks && (picture.kind === "blocks" || picture.kind === "graph" || picture.kind === "plot");

    if (picture.kind === "formula") {
      image.visible = !blocks;
      nativeBox.visible = false;
      caption.visible = blocks;
      caption.content = prose(picture.caption);
    } else if (usesNative) {
      image.visible = false;
      image.height = 0;
      image.width = 0;
      nativeBox.visible = true;
      const hasSidebar = renderer.width >= 108;
      const sidebarCols = hasSidebar
        ? Math.min(44, Math.max(36, Math.round(renderer.width * 0.3))) + 3
        : 0;
      const availCols = Math.max(36, renderer.width - sidebarCols - 8);
      paintNative(availCols);
      const data = pictureData(picture);
      caption.visible = true;
      caption.content = muted(data === undefined ? picture.caption : `${picture.caption} ${data}`);
    } else {
      nativeBox.visible = false;
      image.visible = true;
      caption.visible = true;
      caption.content = muted(picture.caption);
    }

    if (size === undefined || !image.visible) return;
    const columnsPerRow = (size.width / size.height) * image.cellAspectRatio;
    const columns = Math.min(size.width / COLUMN, MAX_COLUMNS);
    const rows = Math.min(columns / columnsPerRow, renderer.height * MAX_HEIGHT);
    image.height = Math.max(1, Math.round(rows));
    image.width = Math.round(rows * columnsPerRow);
  };

  const events = [CliRenderEvents.CAPABILITIES, CliRenderEvents.RESIZE];
  for (const event of events) renderer.on(event, fit);
  box.once(RenderableEvents.DESTROYED, () => {
    for (const event of events) renderer.off(event, fit);
  });

  try {
    const svg = pictureSvg(picture, theme);
    size = svg;
    const draw = (): void => {
      try {
        const { pixels, width, height } = drawSvg(svg);
        const source = NativeImage.fromRgba(pixels, width, height);
        image.source = source;
        source.dispose();
      } catch (e) {
        fail(e);
      }
    };
    // Defer PNG rasterization until the image is actually painted (skipped entirely in `tmux`
    // for blocks/graph/plot/formula because image.visible is false!).
    image.renderBefore = () => {
      if (!image.visible) return;
      image.renderBefore = undefined;
      process.nextTick(draw);
    };
  } catch (e) {
    fail(e);
    return box;
  }
  fit();
  return box;
}

import {
  BoxRenderable,
  CliRenderEvents,
  type CliRenderer,
  ImageRenderable,
  RenderableEvents,
  TextRenderable,
} from "@opentui/core";
import { drawPicture } from "@tuitor/picture";
import { type Picture, pictureData } from "@tuitor/schemas";
import { muted, prose, theme } from "./theme";

// The picture of a question, with its caption. A terminal that shows real pictures (kitty, Ghostty) gets
// the picture itself. Any other, and tmux, gets it in coarse blocks with no letters that one can read, so
// there the caption also says what a plot or a graph holds, and a formula is only text. The terminal tells what it can do a moment
// after the start, and its size can change: the view follows both.

// The part of a picture's canvas that one column shows: its letters are then about as high as the
// terminal's. A larger canvas is made smaller to fit.
const COLUMN = 10;
const MAX_COLUMNS = 64;
// The part of the window's height that a picture may take, so that its question stays on the screen.
const MAX_HEIGHT = 0.5;

export function pictureView(renderer: CliRenderer, picture: Picture): BoxRenderable {
  const box = new BoxRenderable(renderer, { flexDirection: "column" });
  const image = new ImageRenderable(renderer, { height: 0, maxWidth: "100%", flexShrink: 0 });
  const caption = new TextRenderable(renderer, { wrapMode: "word", flexShrink: 0 });
  box.add(image);
  box.add(caption);
  const fail = (e: unknown): void => {
    const why = e instanceof Error ? e.message : String(e);
    caption.visible = true;
    caption.content = prose(`The picture could not be drawn: ${why}`, false, theme.wrong);
  };
  image.onError = fail;

  let size: { width: number; height: number } | undefined;
  const fit = (): void => {
    const blocks = image.effectiveProtocol === "blocks";
    const data = blocks ? pictureData(picture) : undefined;
    caption.content = muted(data === undefined ? picture.caption : `${picture.caption} ${data}`);
    if (picture.kind === "formula") {
      image.visible = !blocks;
      caption.visible = blocks;
      caption.content = prose(picture.caption);
    }
    if (size === undefined) return;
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
    const { png, width, height } = drawPicture(picture, theme);
    size = { width, height };
    image.source = png;
  } catch (e) {
    fail(e);
    return box;
  }
  fit();
  return box;
}

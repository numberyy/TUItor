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
// there the caption also says what a plot or a graph holds. The terminal tells what it can do a moment
// after the start, and its size can change: the view follows both.

// At this width the letters of a picture are about as high as the terminal's.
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
    caption.content = prose(`The picture could not be drawn: ${why}`, false, theme.wrong);
  };
  image.onError = fail;

  let shape: number | undefined;
  const fit = (): void => {
    const data = image.effectiveProtocol === "blocks" ? pictureData(picture) : undefined;
    caption.content = muted(data === undefined ? picture.caption : `${picture.caption} ${data}`);
    if (shape === undefined) return;
    const columnsPerRow = shape * image.cellAspectRatio;
    const rows = Math.min(MAX_COLUMNS / columnsPerRow, renderer.height * MAX_HEIGHT);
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
    shape = width / height;
    image.source = png;
  } catch (e) {
    fail(e);
    return box;
  }
  fit();
  return box;
}

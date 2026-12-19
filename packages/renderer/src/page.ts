import {
  BoxRenderable,
  bold,
  CliRenderEvents,
  type CliRenderer,
  fg,
  StyledText,
  TextRenderable,
} from "@opentui/core";
import { type KeyHint, keyHints, theme } from "./theme";

// The frame of a full-screen page that runs before any Session opens (home, the skill map): a centered
// column with the page's title on top, its content, and its keys on the last row. The content is drawn
// again when the window changes its size.

const PAGE_WIDTH = 84;
const PADDING = 2;
// The rows of a page that are not content: the title, the keys, and the gaps around them.
const CHROME_ROWS = 5;

export abstract class Page extends BoxRenderable {
  private readonly body: BoxRenderable;

  constructor(
    protected readonly renderer: CliRenderer,
    id: string,
    title: string,
    keys: KeyHint[],
  ) {
    super(renderer, {
      id,
      width: "100%",
      height: "100%",
      alignItems: "center",
      backgroundColor: theme.bg,
      focusable: true,
    });
    const column = new BoxRenderable(renderer, {
      flexDirection: "column",
      width: "100%",
      maxWidth: PAGE_WIDTH,
      height: "100%",
      paddingX: PADDING,
      paddingTop: 1,
    });
    column.add(
      new TextRenderable(renderer, {
        flexShrink: 0,
        wrapMode: "none",
        truncate: true,
        content: new StyledText([
          bold(fg(theme.accent)("TUItor")),
          fg(theme.border)("  │  "),
          bold(fg(theme.text)(title)),
        ]),
      }),
    );
    this.body = new BoxRenderable(renderer, {
      flexDirection: "column",
      width: "100%",
      flexGrow: 1,
      flexShrink: 1,
      overflow: "hidden",
      marginY: 1,
    });
    column.add(this.body);
    column.add(new TextRenderable(renderer, { flexShrink: 0, height: 1, content: keyHints(keys) }));
    this.add(column);
    renderer.on(CliRenderEvents.RESIZE, this.repaint);
  }

  protected destroySelf(): void {
    this.renderer.off(CliRenderEvents.RESIZE, this.repaint);
    super.destroySelf();
  }

  // Add the content's lines, for the size of the window now.
  protected abstract paint(): void;

  protected readonly repaint = (): void => {
    for (const child of this.body.getChildren()) {
      this.body.remove(child);
      child.destroyRecursively();
    }
    this.paint();
  };

  protected get contentWidth(): number {
    return Math.min(this.renderer.width, PAGE_WIDTH) - 2 * PADDING;
  }

  protected get contentRows(): number {
    return this.renderer.height - CHROME_ROWS;
  }

  protected line(content: StyledText, options: { indent?: number; selected?: boolean } = {}): void {
    const row = new BoxRenderable(this.renderer, {
      width: "100%",
      flexShrink: 0,
      paddingLeft: options.indent ?? 0,
      backgroundColor: options.selected ? theme.surface : theme.bg,
    });
    row.add(new TextRenderable(this.renderer, { width: "100%", wrapMode: "word", content }));
    this.body.add(row);
  }
}

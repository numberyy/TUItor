import {
  CodeRenderable,
  getTreeSitterClient,
  measureEditText,
  type RenderContext,
  SyntaxStyle,
  type TextareaRenderable,
} from "@opentui/core";
import { codeColors, theme } from "./theme";

// Program code on screen, in color: opentui's parser names the parts of the code and the theme gives
// each its color. The parser runs in a worker, so the text shows at once and its colors a moment later.

// TypeScript's grammar reads JavaScript too.
const FILETYPE = "typescript";

const styles = new WeakMap<RenderContext, SyntaxStyle>();

function styleOf(ctx: RenderContext): SyntaxStyle {
  const style = styles.get(ctx) ?? SyntaxStyle.fromStyles(codeColors, ctx.nativeScene);
  styles.set(ctx, style);
  return style;
}

// Code the learner reads: a question's tests, or code they wrote.
export function codeView(ctx: RenderContext, code: string): CodeRenderable {
  return new CodeRenderable(ctx, {
    content: code,
    filetype: FILETYPE,
    syntaxStyle: styleOf(ctx),
    fg: theme.text,
    wrapMode: "word",
  });
}

// Keep the colors of an editor in step with its text. When the parser fails, `failed` gets the reason
// once, and the code goes on without new colors.
export function colorEditor(editor: TextareaRenderable, failed: (why: string) => void): void {
  editor.syntaxStyle = styleOf(editor.ctx);
  const color = (): void => {
    colorNow(editor).catch((e) => {
      if (editor.isDestroyed || editor.onContentChange === undefined) return;
      editor.onContentChange = undefined;
      failed((e as Error).message);
    });
  };
  editor.onContentChange = color;
  color();
}

async function colorNow(editor: TextareaRenderable): Promise<void> {
  const code = editor.plainText;
  const { highlights = [], error } = await getTreeSitterClient().highlightOnce(code, FILETYPE);
  if (error !== undefined) throw new Error(error);
  // The learner typed on while the parser ran: the request for the new text colors it.
  if (editor.isDestroyed || editor.plainText !== code) return;
  editor.clearAllHighlights();
  for (const [start, end, group] of highlights) {
    const styleId = styleOf(editor.ctx).getStyleId(group);
    if (styleId === null) continue;
    const range = { start: cells(editor, code, start), end: cells(editor, code, end) };
    editor.addHighlightByCharRange({ ...range, styleId });
  }
}

// The place of a character of the code in the editor: the cells before it, without the line breaks.
function cells(editor: TextareaRenderable, code: string, index: number): number {
  const before = code.slice(0, index);
  const breaks = before.split("\n").length - 1;
  return measureEditText(before, { widthMethod: editor.ctx.widthMethod }) - breaks;
}

import {
  CodeRenderable,
  getTreeSitterClient,
  measureEditText,
  type RenderContext,
  SyntaxStyle,
  type TextareaRenderable,
  TextRenderable,
} from "@opentui/core";
import { highlightRanges, highlightToStyledText, normalizeLanguage } from "./highlight";
import { codeColors, theme } from "./theme";

// Program code on screen, in color: JS/TS uses opentui's tree-sitter parser; other languages
// (Python, C, C++/CUDA, Rust, Go, SQL, Bash, JSON) use our local-first lexical highlighter so
// multi-language code renders instantly with zero network fetches.

const TREE_SITTER_LANGS = new Set(["js", "ts"]);

const styles = new WeakMap<RenderContext, SyntaxStyle>();

function styleOf(ctx: RenderContext): SyntaxStyle {
  const style = styles.get(ctx) ?? SyntaxStyle.fromStyles(codeColors, ctx.nativeScene);
  styles.set(ctx, style);
  return style;
}

// Code the learner reads: a question's tests, or code they wrote.
export function codeView(
  ctx: RenderContext,
  code: string,
  language = "ts",
): CodeRenderable | TextRenderable {
  const lang = normalizeLanguage(language);
  if (TREE_SITTER_LANGS.has(lang)) {
    return new CodeRenderable(ctx, {
      content: code,
      filetype: "typescript",
      syntaxStyle: styleOf(ctx),
      fg: theme.text,
      wrapMode: "word",
    });
  }
  return new TextRenderable(ctx, {
    content: highlightToStyledText(code, lang),
    wrapMode: "word",
  });
}

// Keep the colors of an editor in step with its text. For JS/TS uses tree-sitter; for other
// languages uses synchronous lexical highlighting.
export function colorEditor(
  editor: TextareaRenderable,
  failed: (why: string) => void,
  language = "ts",
): void {
  const lang = normalizeLanguage(language);
  editor.syntaxStyle = styleOf(editor.ctx);
  if (!TREE_SITTER_LANGS.has(lang)) {
    const colorSync = (): void => {
      if (editor.isDestroyed) return;
      const code = editor.plainText;
      editor.clearAllHighlights();
      const style = styleOf(editor.ctx);
      for (const r of highlightRanges(code, lang)) {
        const styleId = style.getStyleId(r.group);
        if (styleId === null) continue;
        editor.addHighlightByCharRange({
          start: cells(editor, code, r.start),
          end: cells(editor, code, r.end),
          styleId,
        });
      }
    };
    editor.onContentChange = colorSync;
    colorSync();
    return;
  }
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
  const { highlights = [], error } = await getTreeSitterClient().highlightOnce(code, "typescript");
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

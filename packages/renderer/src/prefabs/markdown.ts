import {
  BoxRenderable,
  bold,
  dim,
  fg,
  italic,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";

// Markdown Prefab: the prose block of the transcript floor. Plain by design (ADR-0004) and
// deterministic for golden frames, so it does not reach for the heavy tree-sitter-backed
// Markdown renderable — it handles the small block/inline subset a tutor actually emits:
// headings, paragraphs, bullet lists, and inline emphasis/code. Anything richer is the
// agent's job to phrase plainly, not the widget's to parse. Word-wrap is the renderer's
// problem (the surface owns geometry), so the agent never counts columns.

export type MarkdownProps = { text: string };

type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "para"; text: string }
  | { kind: "bullet"; text: string };

// Split source into blocks: ATX headings, `- ` / `* ` bullets, blank-line-separated
// paragraphs. Soft line breaks inside a paragraph join with a space (the surface wraps).
function blocks(src: string): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length > 0) {
      out.push({ kind: "para", text: para.join(" ") });
      para = [];
    }
  };
  for (const raw of src.split("\n")) {
    const line = raw.trimEnd();
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (line.trim() === "") {
      flush();
    } else if (heading) {
      flush();
      out.push({ kind: "heading", level: (heading[1] ?? "").length, text: heading[2] ?? "" });
    } else if (bullet) {
      flush();
      out.push({ kind: "bullet", text: bullet[1] ?? "" });
    } else {
      para.push(line.trim());
    }
  }
  flush();
  return out;
}

// Inline tokenizer for `**bold**`, `*italic*`, and `` `code` ``. Scans left to right; the
// first matching delimiter wins, unmatched delimiters render as literal text (a tutor's
// stray asterisk is content, not a crash). Returns styled chunks for one StyledText line.
const INLINE = /(\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`)/;
function inline(text: string): StyledText {
  const chunks: TextChunk[] = [];
  let rest = text;
  while (rest.length > 0) {
    const m = INLINE.exec(rest);
    if (!m || m.index === undefined) {
      chunks.push(plain(rest));
      break;
    }
    if (m.index > 0) chunks.push(plain(rest.slice(0, m.index)));
    if (m[2] !== undefined) chunks.push(bold(m[2]));
    else if (m[3] !== undefined) chunks.push(italic(m[3]));
    else if (m[4] !== undefined) chunks.push(fg(theme.accent)(m[4]));
    rest = rest.slice(m.index + m[0].length);
  }
  return { chunks } as StyledText;
}

function plain(s: string): TextChunk {
  return fg(theme.text)(s);
}

function blockText(ctx: RenderContext, b: Block): TextRenderable {
  if (b.kind === "heading") {
    return new TextRenderable(ctx, {
      wrapMode: "word",
      content: { chunks: [bold(fg(theme.title)(b.text))] } as StyledText,
    });
  }
  if (b.kind === "bullet") {
    const styled = inline(b.text);
    return new TextRenderable(ctx, {
      wrapMode: "word",
      content: { chunks: [dim("• "), ...styled.chunks] } as StyledText,
    });
  }
  return new TextRenderable(ctx, { wrapMode: "word", content: inline(b.text) });
}

// Each mounted card gets a UNIQUE root id (`markdown-<n>`). The Shell tracks mounts — and folds /
// unmounts them — by renderable id, and opentui's remove-by-id takes the FIRST match, so a fixed
// id: "markdown" made every prose card the same handle: folding a finished markdown activity
// deleted the tutor's EARLIER narration card out of the transcript and left the folded one behind
// as a destroyed ghost (the live "my narration vanished" gap). Prose mounts many times per session,
// so this is the one prefab where a fixed id was guaranteed to collide.
let nextMarkdownId = 0;

export const markdownPrefab: PrefabDef<MarkdownProps> = {
  manifest: prefabManifest({
    name: "markdown",
    description: "A block of formatted prose the tutor wrote.",
    propsSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    events: [],
  }),
  mount({ ctx, props }) {
    const root = new BoxRenderable(ctx, {
      id: `markdown-${nextMarkdownId++}`,
      flexDirection: "column",
      width: "100%",
    });
    for (const b of blocks(props.text)) root.add(blockText(ctx, b));
    return root;
  },
};

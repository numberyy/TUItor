import {
  BoxRenderable,
  bold,
  fg,
  type RenderContext,
  StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { CodeSnippet } from "@tuitor/schemas";
import { codeColors, muted, theme } from "./theme";

// Zero-dependency, local-first syntax highlighter for reading and editing code across languages
// without fetching remote WASM grammars. Uses the same semantic palette as `codeColors` (theme.ts).

export type HighlightGroup =
  | "comment"
  | "keyword"
  | "function"
  | "string"
  | "number"
  | "boolean"
  | "constant"
  | "type"
  | "diffAdd"
  | "diffDel"
  | "diffHunk";

export type HighlightRange = { start: number; end: number; group: HighlightGroup };

type LangSpec = {
  lineComment?: string;
  blockComment?: [string, string];
  keywords: Set<string>;
  booleans: Set<string>;
  types: Set<string>;
  tripleQuotes?: boolean;
  backticks?: boolean;
  decorators?: boolean;
  caseInsensitiveKeywords?: boolean;
};

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const PYTHON: LangSpec = {
  lineComment: "#",
  tripleQuotes: true,
  decorators: true,
  keywords: words(
    "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case",
  ),
  booleans: words("True False None"),
  types: words(
    "int float str bool bytes list dict set tuple object Any Optional Union Callable Tensor Module Device dtype",
  ),
};

const C_LIKE: LangSpec = {
  lineComment: "//",
  blockComment: ["/*", "*/"],
  keywords: words(
    "auto break case const continue default do else enum extern for goto if inline register restrict return sizeof static struct switch typedef union volatile while class namespace template typename virtual override final public private protected new delete using constexpr noexcept nullptr try catch throw auto __global__ __device__ __host__ __shared__ __constant__ __syncthreads",
  ),
  booleans: words("true false NULL nullptr"),
  types: words(
    "void char short int long float double signed unsigned bool size_t ssize_t ptrdiff_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t half bfloat16 dim3 float2 float4",
  ),
};

const RUST: LangSpec = {
  lineComment: "//",
  blockComment: ["/*", "*/"],
  keywords: words(
    "as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while",
  ),
  booleans: words("true false Some None Ok Err"),
  types: words(
    "bool char str i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 String Vec Option Result Box Arc Rc Slice",
  ),
};

const JS_TS: LangSpec = {
  lineComment: "//",
  blockComment: ["/*", "*/"],
  backticks: true,
  keywords: words(
    "as async await break case catch class const continue debugger default delete do else enum export extends finally for from function if implements import in instanceof interface let new of package private protected public readonly return static super switch this throw try type typeof var void while with yield",
  ),
  booleans: words("true false null undefined NaN Infinity"),
  types: words(
    "number string boolean bigint symbol object unknown never any void Promise Array Map Set Record Partial Required Readonly",
  ),
};

const GO: LangSpec = {
  lineComment: "//",
  blockComment: ["/*", "*/"],
  backticks: true,
  keywords: words(
    "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var",
  ),
  booleans: words("true false nil iota"),
  types: words(
    "bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any",
  ),
};

const SQL: LangSpec = {
  lineComment: "--",
  blockComment: ["/*", "*/"],
  caseInsensitiveKeywords: true,
  keywords: words(
    "select from where join left right inner outer full cross on group by order having limit offset insert into values update set delete create table index view drop alter add column primary key foreign references distinct union all as and or not in is between like case when then else end with recursive over partition",
  ),
  booleans: words("true false null"),
  types: words(
    "int integer bigint real float double numeric decimal text varchar char boolean date timestamp json jsonb",
  ),
};

const BASH: LangSpec = {
  lineComment: "#",
  backticks: true,
  keywords: words(
    "if then else elif fi for while until do done case esac in function select return exit local export readonly unset shift break continue trap set",
  ),
  booleans: words("true false"),
  types: words(""),
};

const JSON_SPEC: LangSpec = {
  keywords: words(""),
  booleans: words("true false null"),
  types: words(""),
};

const ALIASES: Record<string, { canonical: string; spec: LangSpec }> = {
  py: { canonical: "python", spec: PYTHON },
  python: { canonical: "python", spec: PYTHON },
  python3: { canonical: "python", spec: PYTHON },
  triton: { canonical: "python", spec: PYTHON },
  c: { canonical: "c", spec: C_LIKE },
  h: { canonical: "c", spec: C_LIKE },
  cpp: { canonical: "cpp", spec: C_LIKE },
  "c++": { canonical: "cpp", spec: C_LIKE },
  cc: { canonical: "cpp", spec: C_LIKE },
  cxx: { canonical: "cpp", spec: C_LIKE },
  hpp: { canonical: "cpp", spec: C_LIKE },
  cu: { canonical: "cuda", spec: C_LIKE },
  cuh: { canonical: "cuda", spec: C_LIKE },
  cuda: { canonical: "cuda", spec: C_LIKE },
  rs: { canonical: "rust", spec: RUST },
  rust: { canonical: "rust", spec: RUST },
  js: { canonical: "js", spec: JS_TS },
  javascript: { canonical: "js", spec: JS_TS },
  jsx: { canonical: "js", spec: JS_TS },
  ts: { canonical: "ts", spec: JS_TS },
  typescript: { canonical: "ts", spec: JS_TS },
  tsx: { canonical: "ts", spec: JS_TS },
  go: { canonical: "go", spec: GO },
  golang: { canonical: "go", spec: GO },
  sql: { canonical: "sql", spec: SQL },
  sh: { canonical: "bash", spec: BASH },
  bash: { canonical: "bash", spec: BASH },
  shell: { canonical: "bash", spec: BASH },
  zsh: { canonical: "bash", spec: BASH },
  json: { canonical: "json", spec: JSON_SPEC },
};

const TITLES: Record<string, string> = {
  python: "Python",
  c: "C",
  cpp: "C++",
  cuda: "CUDA",
  rust: "Rust",
  js: "JavaScript",
  ts: "TypeScript",
  go: "Go",
  sql: "SQL",
  bash: "Bash",
  json: "JSON",
  diff: "Diff",
};

export function normalizeLanguage(language: string): string {
  const key = language.trim().toLowerCase();
  if (key === "diff" || key === "patch") return "diff";
  return ALIASES[key]?.canonical ?? key;
}

export function languageTitle(language: string): string {
  const canonical = normalizeLanguage(language);
  return (
    TITLES[canonical] ??
    (canonical ? canonical.charAt(0).toUpperCase() + canonical.slice(1) : "Code")
  );
}

export function languageFromPath(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "diff" || ext === "patch") return "diff";
  return ALIASES[ext]?.canonical ?? (ext || "text");
}

function specFor(language: string): LangSpec | undefined {
  return ALIASES[language.trim().toLowerCase()]?.spec;
}

// Tokenize `code` into non-overlapping highlighted ranges for `language`.
export function highlightRanges(code: string, language: string): HighlightRange[] {
  if (normalizeLanguage(language) === "diff") {
    const ranges: HighlightRange[] = [];
    let pos = 0;
    for (const line of code.split("\n")) {
      const end = pos + line.length;
      if (line.startsWith("@@")) {
        ranges.push({ start: pos, end, group: "diffHunk" });
      } else if (
        line.startsWith("diff --git") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ")
      ) {
        ranges.push({ start: pos, end, group: "comment" });
      } else if (line.startsWith("+")) {
        ranges.push({ start: pos, end, group: "diffAdd" });
      } else if (line.startsWith("-")) {
        ranges.push({ start: pos, end, group: "diffDel" });
      }
      pos = end + 1;
    }
    return ranges;
  }
  const spec = specFor(language);
  if (!spec) return [];
  const ranges: HighlightRange[] = [];
  const n = code.length;
  let i = 0;

  while (i < n) {
    // Line comments
    if (spec.lineComment && code.startsWith(spec.lineComment, i)) {
      const end = code.indexOf("\n", i);
      const stop = end < 0 ? n : end;
      ranges.push({ start: i, end: stop, group: "comment" });
      i = stop;
      continue;
    }
    // Block comments
    if (spec.blockComment && code.startsWith(spec.blockComment[0], i)) {
      const close = code.indexOf(spec.blockComment[1], i + spec.blockComment[0].length);
      const stop = close < 0 ? n : close + spec.blockComment[1].length;
      ranges.push({ start: i, end: stop, group: "comment" });
      i = stop;
      continue;
    }
    // Python decorators (@triton.jit)
    if (spec.decorators && code[i] === "@") {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.]/.test(code[j] ?? "")) j++;
      if (j > i + 1) {
        ranges.push({ start: i, end: j, group: "function" });
        i = j;
        continue;
      }
    }
    // Triple-quoted strings (Python)
    if (spec.tripleQuotes && (code.startsWith('"""', i) || code.startsWith("'''", i))) {
      const quote = code.slice(i, i + 3);
      let j = i + 3;
      while (j < n && !code.startsWith(quote, j)) {
        j += code[j] === "\\" ? 2 : 1;
      }
      const stop = Math.min(n, j + 3);
      ranges.push({ start: i, end: stop, group: "string" });
      i = stop;
      continue;
    }
    // Quoted strings
    const ch = code[i] ?? "";
    if (ch === '"' || ch === "'" || (spec.backticks && ch === "`")) {
      // Rust lifetimes ('a, 'static) are not char literals when followed by an ident char and no closing quote.
      if (
        spec === RUST &&
        ch === "'" &&
        /[A-Za-z_]/.test(code[i + 1] ?? "") &&
        code[i + 2] !== "'"
      ) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_]/.test(code[j] ?? "")) j++;
        ranges.push({ start: i, end: j, group: "type" });
        i = j;
        continue;
      }
      let j = i + 1;
      while (j < n && code[j] !== ch && (ch === "`" || code[j] !== "\n")) {
        j += code[j] === "\\" ? 2 : 1;
      }
      const stop = j < n && code[j] === ch ? j + 1 : j;
      ranges.push({ start: i, end: stop, group: "string" });
      i = stop;
      continue;
    }
    // Numbers (decimal, hex, binary, octal, scientific, with optional type suffix; preserves `..` ranges)
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1] ?? ""))) {
      let j = i + 1;
      if (ch === "0" && (code[j] === "x" || code[j] === "X")) {
        j++;
        while (j < n && /[0-9A-Fa-f_]/.test(code[j] ?? "")) j++;
      } else if (
        ch === "0" &&
        (code[j] === "b" || code[j] === "B" || code[j] === "o" || code[j] === "O")
      ) {
        j++;
        while (j < n && /[0-9_]/.test(code[j] ?? "")) j++;
      } else {
        while (j < n && /[0-9_]/.test(code[j] ?? "")) j++;
        if (code[j] === "." && code[j + 1] !== ".") {
          j++;
          while (j < n && /[0-9_]/.test(code[j] ?? "")) j++;
        }
        if (j < n && (code[j] === "e" || code[j] === "E")) {
          j++;
          if (j < n && (code[j] === "+" || code[j] === "-")) j++;
          while (j < n && /[0-9_]/.test(code[j] ?? "")) j++;
        }
      }
      while (j < n && /[a-zA-Z0-9_]/.test(code[j] ?? "")) j++;
      ranges.push({ start: i, end: j, group: "number" });
      i = j;
      continue;
    }
    // Identifiers: keywords, booleans, types, function calls
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(code[j] ?? "")) j++;
      const word = code.slice(i, j);
      const lookup = spec.caseInsensitiveKeywords ? word.toLowerCase() : word;
      if (spec.keywords.has(lookup)) {
        ranges.push({ start: i, end: j, group: "keyword" });
      } else if (spec.booleans.has(lookup)) {
        ranges.push({ start: i, end: j, group: "boolean" });
      } else if (spec.types.has(lookup)) {
        ranges.push({ start: i, end: j, group: "type" });
      } else {
        let k = j;
        while (k < n && code[k] === " ") k++;
        if (code[k] === "(") {
          ranges.push({ start: i, end: j, group: "function" });
        } else if (/^[A-Z][A-Z0-9_]{2,}$/.test(word)) {
          ranges.push({ start: i, end: j, group: "constant" });
        } else if (/^[A-Z][A-Za-z0-9]*$/.test(word) && word.length > 1) {
          ranges.push({ start: i, end: j, group: "type" });
        }
      }
      i = j;
      continue;
    }
    i++;
  }
  return ranges;
}

function colorOf(group: HighlightGroup): string {
  if (group === "diffAdd") return theme.correct;
  if (group === "diffDel") return theme.wrong;
  if (group === "diffHunk") return theme.accent;
  return codeColors[group]?.fg ?? theme.text;
}

// Convert one slice [from, to) of `code` using precomputed `ranges` into OpenTUI TextChunks.
function lineChunks(
  code: string,
  from: number,
  to: number,
  ranges: HighlightRange[],
  startIdx: number,
): { chunks: TextChunk[]; nextIdx: number } {
  const chunks: TextChunk[] = [];
  let pos = from;
  let idx = startIdx;
  while (idx < ranges.length && (ranges[idx]?.end ?? 0) <= from) idx++;
  while (idx < ranges.length && (ranges[idx]?.start ?? to) < to) {
    const r = ranges[idx];
    if (!r) break;
    if (r.start > pos) chunks.push(fg(theme.text)(code.slice(pos, Math.min(r.start, to))));
    const segStart = Math.max(pos, r.start);
    const segEnd = Math.min(to, r.end);
    if (segEnd > segStart) chunks.push(fg(colorOf(r.group))(code.slice(segStart, segEnd)));
    pos = segEnd;
    if (r.end <= to) idx++;
    else break;
  }
  if (pos < to) chunks.push(fg(theme.text)(code.slice(pos, to)));
  return { chunks, nextIdx: idx };
}

export function highlightToStyledText(code: string, language: string): StyledText {
  const ranges = highlightRanges(code, language);
  const { chunks } = lineChunks(code, 0, code.length, ranges, 0);
  return new StyledText(chunks.length > 0 ? chunks : [fg(theme.text)(code)]);
}

// Render a read-only CodeSnippet with optional header, right-aligned line numbers, highlight
// markers (`▸`), and multi-language syntax colors.
export function snippetView(ctx: RenderContext, snippet: CodeSnippet): BoxRenderable {
  const box = new BoxRenderable(ctx, {
    flexDirection: "column",
    width: "100%",
    flexShrink: 0,
    backgroundColor: theme.surface,
    paddingX: 1,
    marginY: 0,
  });
  const lines = snippet.code.replace(/\r\n/g, "\n").split("\n");
  const startLine = snippet.startLine ?? 1;
  const endLine = startLine + lines.length - 1;
  const highlighted = new Set(snippet.highlightLines ?? []);
  const lang = normalizeLanguage(snippet.language);
  const lineSpan = startLine === endLine ? `${startLine}` : `${startLine}–${endLine}`;
  const header = snippet.filename ? `${snippet.filename}:${lineSpan} (${lang})` : lang;
  box.add(
    new TextRenderable(ctx, {
      width: "100%",
      flexShrink: 0,
      wrapMode: "none",
      truncate: true,
      content: muted(header),
    }),
  );

  const normalizedCode = lines.join("\n");
  const ranges = highlightRanges(normalizedCode, lang);
  const numWidth = String(endLine).length;
  const hasMarks = highlighted.size > 0;
  const gutterWidth = (hasMarks ? 2 : 0) + numWidth + 3;
  let offset = 0;
  let rangeIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? "";
    const lineNo = startLine + i;
    const marked = highlighted.has(lineNo);
    const { chunks, nextIdx } = lineChunks(
      normalizedCode,
      offset,
      offset + lineText.length,
      ranges,
      rangeIdx,
    );
    rangeIdx = nextIdx;
    offset += lineText.length + 1;

    const gutter: TextChunk[] = [];
    if (hasMarks) gutter.push(marked ? bold(fg(theme.warn)("▸ ")) : fg(theme.muted)("  "));
    const numStr = String(lineNo).padStart(numWidth);
    gutter.push(marked ? bold(fg(theme.warn)(numStr)) : fg(theme.muted)(numStr));
    gutter.push(fg(theme.border)(" │ "));

    const row = new BoxRenderable(ctx, {
      flexDirection: "row",
      width: "100%",
      flexShrink: 0,
    });
    row.add(
      new TextRenderable(ctx, {
        width: gutterWidth,
        flexShrink: 0,
        wrapMode: "none",
        content: new StyledText(gutter),
      }),
    );
    row.add(
      new TextRenderable(ctx, {
        flexGrow: 1,
        flexShrink: 1,
        wrapMode: "word",
        content: new StyledText(chunks.length > 0 ? chunks : [fg(theme.text)("")]),
      }),
    );
    box.add(row);
  }
  return box;
}

export type ProseSegment =
  { kind: "text"; text: string } | { kind: "snippet"; snippet: CodeSnippet };

// Split prose that may contain Markdown fenced code blocks (```lang ... ```) into plain text and
// highlighted CodeSnippet segments. Unclosed fences or plain prose stay untouched.
// Uses a linear indexOf scan (no backtracking regex) to stay O(n) on arbitrary model output.
export function splitFencedCode(text: string): ProseSegment[] {
  const segments: ProseSegment[] = [];
  let pos = 0;
  let last = 0;
  while (pos < text.length) {
    const openIdx = text.indexOf("```", pos);
    if (openIdx === -1) break;
    const nlIdx = text.indexOf("\n", openIdx + 3);
    if (nlIdx === -1) break;
    const header = text.slice(openIdx + 3, nlIdx).replace(/\r$/, "");
    const langMatch = /^([A-Za-z0-9_+-]*)[ \t]*$/.exec(header);
    if (!langMatch) {
      pos = nlIdx + 1;
      continue;
    }
    const closeIdx = text.indexOf("\n```", nlIdx);
    if (closeIdx === -1) break;
    const before = text.slice(last, openIdx).trim();
    if (before.length > 0) segments.push({ kind: "text", text: before });
    const lang = (langMatch[1] ?? "").trim() || "text";
    const code = text.slice(nlIdx + 1, closeIdx).replace(/\r$/, "");
    if (code.trim().length > 0) {
      segments.push({ kind: "snippet", snippet: { language: lang, code } });
    }
    last = closeIdx + 4;
    pos = last;
  }
  const after = text.slice(last).trim();
  if (after.length > 0) segments.push({ kind: "text", text: after });
  return segments.length > 0 ? segments : [{ kind: "text", text }];
}

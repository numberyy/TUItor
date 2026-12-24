import { afterEach, describe, expect, test } from "bun:test";
import { TextareaRenderable } from "@opentui/core";
import type { TestRendererSetup } from "@opentui/core/testing";
import { codeView, colorEditor } from "../src/code";
import {
  highlightRanges,
  languageFromPath,
  languageTitle,
  normalizeLanguage,
  snippetView,
  splitFencedCode,
} from "../src/highlight";
import { codeColors } from "../src/theme";
import { setupRenderer } from "./helpers";

let setup: TestRendererSetup | undefined;

afterEach(async () => {
  if (!setup) return;
  setup.renderer.destroy();
  await setup.renderer.closed;
  setup = undefined;
});

function tokens(code: string, lang: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of highlightRanges(code, lang)) {
    const list = out[r.group] ?? [];
    list.push(code.slice(r.start, r.end));
    out[r.group] = list;
  }
  return out;
}

function hex(rgba: number[]): string {
  return `#${rgba
    .slice(0, 3)
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("")}`;
}

function inColor(color: string | undefined): string[] {
  if (!setup) return [];
  return setup
    .captureSpans()
    .lines.flatMap((l) => l.spans)
    .filter((s) => hex(s.fg.toInts()) === color && s.text.trim() !== "")
    .map((s) => s.text.trim());
}

describe("highlightRanges — multi-language local-first lexer", () => {
  test("Python/PyTorch/Triton: keywords, decorators, comments, scientific numbers, types, calls", () => {
    const code = [
      "@triton.jit",
      "def sdpa(q: Tensor, eps: float = 1e-5):",
      "    # scale by sqrt(d_k)",
      '    return softmax(q, dim=-1)  # "ok"',
    ].join("\n");
    const t = tokens(code, "python");
    expect(t.function).toEqual(["@triton.jit", "sdpa", "softmax"]);
    expect(t.keyword).toEqual(["def", "return"]);
    expect(t.type).toEqual(["Tensor", "float"]);
    expect(t.number).toEqual(["1e-5", "1"]);
    expect(t.comment).toEqual(["# scale by sqrt(d_k)", '# "ok"']);
  });

  test("C and CUDA: qualifiers, types, hex numbers, block and line comments", () => {
    const code = [
      "/* fused tile */",
      "__global__ void gemm(const half* a, size_t n) {",
      "  int mask = 0xff;",
      "  __syncthreads(); // barrier",
      "}",
    ].join("\n");
    const t = tokens(code, "cuda");
    expect(t.comment).toEqual(["/* fused tile */", "// barrier"]);
    expect(t.keyword).toEqual(["__global__", "const", "__syncthreads"]);
    expect(t.type).toEqual(["void", "half", "size_t", "int"]);
    expect(t.number).toEqual(["0xff"]);
    expect(t.function).toEqual(["gemm"]);
  });

  test("Rust: lifetimes vs char literals, ranges, types and keywords", () => {
    const code =
      "fn take<'a>(s: &'a str) -> Option<char> {\n  for i in 0..10 { return Some('x'); }\n  None\n}";
    const t = tokens(code, "rust");
    expect(t.keyword).toEqual(["fn", "for", "in", "return"]);
    expect(t.type).toEqual(["'a", "'a", "str", "Option", "char"]);
    expect(t.boolean).toEqual(["Some", "None"]);
    expect(t.string).toEqual(["'x'"]);
    expect(t.number).toEqual(["0", "10"]);
  });

  test("SQL, Go, Bash, and JSON aliases and normalization", () => {
    expect(tokens("SELECT id FROM runs WHERE ok = TRUE -- done", "sql")).toMatchObject({
      keyword: ["SELECT", "FROM", "WHERE"],
      boolean: ["TRUE"],
      comment: ["-- done"],
    });
    expect(tokens("func main() { return nil }", "golang")).toMatchObject({
      keyword: ["func", "return"],
      function: ["main"],
      boolean: ["nil"],
    });
    expect(normalizeLanguage("py")).toBe("python");
    expect(normalizeLanguage("cu")).toBe("cuda");
    expect(languageFromPath("kernels/flash_attn.cu")).toBe("cuda");
    expect(languageFromPath("src/kv_cache.rs")).toBe("rust");
    expect(languageTitle("python")).toBe("Python");
    expect(languageTitle("ts")).toBe("TypeScript");
    expect(languageTitle("cuda")).toBe("CUDA");
    expect(languageTitle("diff")).toBe("Diff");
    expect(tokens("@@ -1,2 +1,2 @@\n-old\n+new\n--- a/x.py", "diff")).toEqual({
      diffHunk: ["@@ -1,2 +1,2 @@"],
      diffDel: ["-old"],
      diffAdd: ["+new"],
      comment: ["--- a/x.py"],
    });
  });
});

describe("splitFencedCode", () => {
  test("splits Markdown fenced blocks into snippets while preserving surrounding prose", () => {
    const input = "Look at this:\n```python\ndef f(x):\n    return x * 2\n```\nWhy does it double?";
    expect(splitFencedCode(input)).toEqual([
      { kind: "text", text: "Look at this:" },
      { kind: "snippet", snippet: { language: "python", code: "def f(x):\n    return x * 2" } },
      { kind: "text", text: "Why does it double?" },
    ]);
    expect(splitFencedCode("plain `inline` prose")).toEqual([
      { kind: "text", text: "plain `inline` prose" },
    ]);
  });
});

describe("snippetView and synchronous non-JS editor/view highlighting", () => {
  test("snippetView renders filename, line range, line numbers, highlight marker, and syntax colors", async () => {
    setup = await setupRenderer(72, 12);
    setup.renderer.root.add(
      snippetView(setup.renderer, {
        language: "python",
        filename: "attention.py",
        startLine: 40,
        highlightLines: [41],
        code: "def scale(q, d_k):\n    return q / (d_k ** 0.5)",
      }),
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("attention.py:40–41 (python)");
    expect(frame).toContain("  40 │ def scale(q, d_k):");
    expect(frame).toContain("▸ 41 │     return q / (d_k ** 0.5)");
    expect(inColor(codeColors.keyword?.fg)).toEqual(["def", "return"]);
    expect(inColor(codeColors.function?.fg)).toEqual(["scale"]);
    expect(inColor(codeColors.number?.fg)).toEqual(["0.5"]);
  });

  test("snippetView aligns wrapped continuation lines past the line-number gutter", async () => {
    setup = await setupRenderer(38, 8);
    setup.renderer.root.add(
      snippetView(setup.renderer, {
        language: "python",
        filename: "sdpa.py",
        startLine: 18,
        highlightLines: [18],
        code: "def decode_attention(q, k_new, v_new, cache):",
      }),
    );
    await setup.renderOnce();
    const rows = setup.captureCharFrame().split("\n");
    const first = rows.find((r) => r.includes("▸ 18 │ ")) ?? "";
    const cont = rows[rows.indexOf(first) + 1] ?? "";
    // The continuation starts aligned with the code column, after the gutter width.
    const codeCol = first.indexOf("def ");
    expect(codeCol).toBeGreaterThan(5);
    expect(cont.slice(0, codeCol).trim()).toBe("");
    expect(cont.trim()).toContain("cache):");
  });

  test("codeView and colorEditor highlight Python synchronously without tree-sitter", async () => {
    setup = await setupRenderer(60, 8);
    setup.renderer.root.add(codeView(setup.renderer, "def f(x): return 42", "python"));
    await setup.renderOnce();
    expect(inColor(codeColors.keyword?.fg)).toEqual(["def", "return"]);
    expect(inColor(codeColors.number?.fg)).toEqual(["42"]);

    setup.renderer.destroy();
    await setup.renderer.closed;
    setup = await setupRenderer(60, 8);
    const editor = new TextareaRenderable(setup.renderer, {
      initialValue: "def g(x):\n    return True",
      width: "100%",
    });
    setup.renderer.root.add(editor);
    colorEditor(
      editor,
      (why) => {
        throw new Error(why);
      },
      "python",
    );
    await setup.renderOnce();
    expect(inColor(codeColors.keyword?.fg)).toEqual(["def", "return"]);
    expect(inColor(codeColors.boolean?.fg)).toEqual(["True"]);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLearnPlan,
  buildSourceExtract,
  chunkSource,
  readSource,
  SCAN_CAP_BYTES,
  SOURCE_CAP_BYTES,
} from "../src/ingestion";

// Source ingestion (ADR-0023): the pure decision is testable without a socket or renderer. The
// restriction emission itself rides runLearn (socket + live session) and is integration-covered by
// the dogfood; here we pin the file-vs-topic decision, the size/binary handling, and the seed shape —
// buildLearnPlan's `ingested` flag is exactly what gates the restrictSession call in runLearn.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-ingest-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readSource", () => {
  test("a real file -> label (basename, no ext, -/_ -> spaces), filename, content", () => {
    const path = join(dir, "rust-notes.md");
    writeFileSync(path, "# Ownership\nmove semantics", "utf-8");
    const src = readSource(path);
    expect(src).not.toBeNull();
    expect(src?.label).toBe("rust notes");
    expect(src?.filename).toBe("rust-notes.md");
    expect(src?.content).toBe("# Ownership\nmove semantics");
  });

  test("a bare topic string (no such file) -> null, so it stays a topic", () => {
    expect(readSource("Rust ownership")).toBeNull();
  });

  test("a directory path -> null (not a regular file)", () => {
    expect(readSource(dir)).toBeNull();
  });

  test("a file exactly at the cap -> inlined whole, byte-identical (the MVP path)", () => {
    const path = join(dir, "at-cap.txt");
    const body = "y".repeat(SOURCE_CAP_BYTES);
    writeFileSync(path, body, "utf-8");
    const src = readSource(path);
    expect(src?.content).toBe(body);
  });

  test("an oversize TEXT file -> a bounded extract, never a blind cut at the cap", () => {
    // Well over the old cap: 60 markdown sections of distinct prose, ~200 KB total.
    const sections: string[] = [];
    for (let s = 0; s < 60; s++) {
      const paras: string[] = [];
      for (let p = 0; p < 8; p++) {
        paras.push(
          Array.from(
            { length: 55 },
            (_, w) => `section${s} para${p} word${w} lorem${s * 100 + w}`,
          ).join(" "),
        );
      }
      sections.push(`## Section ${s}\n\n${paras.join("\n\n")}`);
    }
    const path = join(dir, "big-notes.md");
    writeFileSync(path, `# Big Notes\n\n${sections.join("\n\n")}`, "utf-8");
    const src = readSource(path);
    expect(src).not.toBeNull();
    // The bound is a guarantee: the whole seed content stays within the cap.
    expect(Buffer.byteLength(src?.content ?? "", "utf-8")).toBeLessThanOrEqual(SOURCE_CAP_BYTES);
    // The seed is honest about being partial: the note names the extract, elisions are marked inline,
    // and the outline shows the full structure with included/elided marks.
    expect(src?.content).toContain("[EXTRACT");
    expect(src?.content).toContain("treat elided material as unknown");
    expect(src?.content).toContain("[…elided:");
    expect(src?.content).toContain("Outline of the full source");
    expect(src?.content).toContain("✓ ");
    expect(src?.content).toContain("· ");
    // Real material survives: the opening chunk (title) and some section prose are in the extract.
    expect(src?.content).toContain("# Big Notes");
    expect(src?.content).toContain("lorem");
  });

  test("an oversize repetitive one-line file (the old truncation case) -> bounded extract, honest note", () => {
    const path = join(dir, "big.txt");
    writeFileSync(path, "x".repeat(SOURCE_CAP_BYTES + 5000), "utf-8");
    const src = readSource(path);
    expect(src).not.toBeNull();
    expect(Buffer.byteLength(src?.content ?? "", "utf-8")).toBeLessThanOrEqual(SOURCE_CAP_BYTES);
    expect(src?.content).toContain("[EXTRACT");
    expect(src?.content).toContain("xxx");
  });

  test("an oversize BINARY file -> the old honest truncation (chunking bytes is meaningless)", () => {
    const path = join(dir, "blob.bin");
    const bytes = Buffer.alloc(SOURCE_CAP_BYTES + 5000, 0x41);
    bytes[100] = 0; // a NUL in the head marks it binary
    writeFileSync(path, bytes);
    const src = readSource(path);
    expect(src).not.toBeNull();
    expect(src?.content.endsWith("[…truncated]")).toBe(true);
    expect(Buffer.byteLength(src?.content ?? "", "utf-8")).toBeLessThanOrEqual(
      SOURCE_CAP_BYTES + Buffer.byteLength("\n\n[…truncated]", "utf-8"),
    );
  });

  test("a file past the scan cap -> only the head is read, and the note says so", () => {
    const path = join(dir, "huge.md");
    const para = "alpha beta gamma delta epsilon zeta eta theta iota kappa\n\n";
    writeFileSync(
      path,
      `# Huge\n\n## Head\n\n${para.repeat(Math.ceil((SCAN_CAP_BYTES + 100_000) / para.length))}`,
      "utf-8",
    );
    const src = readSource(path);
    expect(src).not.toBeNull();
    expect(Buffer.byteLength(src?.content ?? "", "utf-8")).toBeLessThanOrEqual(SOURCE_CAP_BYTES);
    expect(src?.content).toContain("was scanned; nothing past that point was read or outlined");
  });
});

describe("chunkSource", () => {
  test("splits at ATX headings when there are at least two, keeping the heading with its section", () => {
    const { chunks, headings } = chunkSource("intro\n\n# One\n\nbody one\n\n## Two\n\nbody two");
    expect(headings.map((h) => h.title)).toEqual(["One", "Two"]);
    expect(headings.map((h) => h.level)).toEqual([1, 2]);
    expect(chunks[0]?.text).toBe("intro");
    expect(chunks[0]?.headingIndex).toBeNull();
    expect(chunks[1]?.text).toBe("# One\n\nbody one");
    expect(chunks[1]?.headingIndex).toBe(0);
    expect(chunks[2]?.headingIndex).toBe(1);
  });

  test("a lone heading does not force sections; fenced ``` code hides # lines from heading detection", () => {
    const solo = chunkSource("# Only\n\nprose here");
    expect(solo.headings).toEqual([]);
    const fenced = chunkSource("# A\n\n```sh\n# not a heading\n```\n\n# B\n\ntail");
    expect(fenced.headings.map((h) => h.title)).toEqual(["A", "B"]);
  });

  test("unheaded prose chunks at paragraph boundaries near the target size", () => {
    const para = `${"word ".repeat(100)}end`;
    const { chunks, headings } = chunkSource(Array.from({ length: 30 }, () => para).join("\n\n"));
    expect(headings).toEqual([]);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(Buffer.byteLength(c.text, "utf-8")).toBeLessThanOrEqual(5000);
  });
});

describe("buildSourceExtract", () => {
  test("prefers content-dense chunks over repetitive filler, but always keeps the opening", () => {
    const opening = "# Title\n\nthe opening context";
    const filler = Array.from({ length: 40 }, () => "same same same same same".repeat(30)).join(
      "\n\n",
    );
    const dense = Array.from(
      { length: 40 },
      (_, i) => `distinct${i} unique${i} varied${i} rich${i} deep${i}`,
    ).join(" ");
    const text = `${opening}\n\n${filler}\n\n${dense}\n\n${filler}`;
    const size = Buffer.byteLength(text, "utf-8");
    const out = buildSourceExtract(text, { fileBytes: size, scannedBytes: size, budget: 9_000 });
    expect(Buffer.byteLength(out, "utf-8")).toBeLessThanOrEqual(9_000);
    expect(out).toContain("the opening context");
    expect(out).toContain("distinct7 unique7");
    expect(out).toContain("[…elided:");
  });

  test("holds the byte bound even under a budget too small for the estimate (last-resort keeper)", () => {
    const text = Array.from({ length: 50 }, (_, i) => `p${i} ${"tok".repeat(200)}`).join("\n\n");
    const size = Buffer.byteLength(text, "utf-8");
    const out = buildSourceExtract(text, { fileBytes: size, scannedBytes: size, budget: 600 });
    expect(Buffer.byteLength(out, "utf-8")).toBeLessThanOrEqual(600);
  });
});

describe("buildLearnPlan", () => {
  test("a topic -> ingested:false; display and agentSeed are BOTH the learner's literal words", () => {
    const plan = buildLearnPlan("Rust ownership");
    expect(plan.ingested).toBe(false);
    expect(plan.label).toBe("Rust ownership");
    // TUItor never rewrites the learner's input: the transcript shows it verbatim and the agent gets it
    // verbatim. The teaching arc (propose+ratify a syllabus first) lives in the system prompt + the teach
    // posture + the encode-before-test gate — NOT a "Teach me … propose a short lesson plan" rewrite.
    expect(plan.display).toBe("Rust ownership");
    expect(plan.agentSeed).toBe("Rust ownership");
    expect(plan.display).not.toContain("Teach me");
    expect(plan.agentSeed).not.toContain("propose a short lesson plan");
    expect(plan.filename).toBeUndefined();
  });

  test("a file -> ingested:true; display is a clean label, agentSeed inlines the material", () => {
    const path = join(dir, "linux_pipes.txt");
    writeFileSync(path, "stdin | stdout", "utf-8");
    const plan = buildLearnPlan(path);
    expect(plan.ingested).toBe(true);
    expect(plan.label).toBe("linux pipes");
    expect(plan.filename).toBe("linux_pipes.txt");
    // The transcript shows a clean label, NEVER the inlined file body; the agent receives the material.
    expect(plan.display).toBe("Learn from linux_pipes.txt");
    expect(plan.display).not.toContain("stdin | stdout");
    expect(plan.agentSeed).toContain("Teach me from this material (linux_pipes.txt)");
    expect(plan.agentSeed).toContain("stdin | stdout");
  });

  test("a small file's seed is byte-identical to the MVP shape — no extract machinery leaks in", () => {
    const path = join(dir, "small.md");
    const body = "# Pipes\n\nstdin flows to stdout\n\nand onward";
    writeFileSync(path, body, "utf-8");
    const plan = buildLearnPlan(path);
    expect(plan.agentSeed).toBe(`Teach me from this material (small.md):\n\n${body}`);
    expect(plan.agentSeed).not.toContain("[EXTRACT");
    expect(plan.agentSeed).not.toContain("elided");
  });

  test("an over-cap file still ingests (restriction gate unchanged) with a bounded, honest seed", () => {
    const path = join(dir, "big_manual.md");
    const sections = Array.from(
      { length: 40 },
      (_, s) =>
        `## Part ${s}\n\n${Array.from({ length: 60 }, (_, w) => `part${s} term${w} detail${s * 61 + w}`).join(" ")}`,
    );
    writeFileSync(path, `# Manual\n\n${sections.join("\n\n")}`, "utf-8");
    const plan = buildLearnPlan(path);
    // Trust semantics are untouched: it is an ingestion, keyed on the same absolute path.
    expect(plan.ingested).toBe(true);
    expect(plan.path).toBe(path);
    expect(plan.label).toBe("big manual");
    expect(plan.display).toBe("Learn from big_manual.md");
    // The seed stays bounded (material cap + the fixed instruction line) and names its elisions.
    expect(Buffer.byteLength(plan.agentSeed, "utf-8")).toBeLessThanOrEqual(SOURCE_CAP_BYTES + 200);
    expect(plan.agentSeed).toContain("[EXTRACT");
    expect(plan.agentSeed).toContain("[…elided:");
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLearnPlan, readSource, SOURCE_CAP_BYTES } from "../src/ingestion";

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

  test("an oversize file -> truncated to the cap with an honest marker", () => {
    const path = join(dir, "big.txt");
    writeFileSync(path, "x".repeat(SOURCE_CAP_BYTES + 5000), "utf-8");
    const src = readSource(path);
    expect(src).not.toBeNull();
    expect(src?.content.endsWith("[…truncated]")).toBe(true);
    // The first SOURCE_CAP_BYTES of payload survive; the marker is appended, not counted in.
    expect(src?.content.startsWith("x".repeat(SOURCE_CAP_BYTES))).toBe(true);
    expect(src?.content).not.toContain("x".repeat(SOURCE_CAP_BYTES + 1));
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
});

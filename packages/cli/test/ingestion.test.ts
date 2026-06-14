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
  test("a topic -> ingested:false, a 'Teach me <topic>' seed that solicits the plan first", () => {
    const plan = buildLearnPlan("Rust ownership");
    expect(plan.ingested).toBe(false);
    expect(plan.label).toBe("Rust ownership");
    // The cold open SOLICITS the lesson plan before the first activity (audit P0-3): the seed opens
    // on the topic, then asks the agent to propose+ratify the arc first.
    expect(plan.seed).toContain("Teach me Rust ownership");
    expect(plan.seed).toContain("propose a short lesson plan");
    expect(plan.filename).toBeUndefined();
  });

  test("a file -> ingested:true, label from basename, seed inlines the material + filename", () => {
    const path = join(dir, "linux_pipes.txt");
    writeFileSync(path, "stdin | stdout", "utf-8");
    const plan = buildLearnPlan(path);
    expect(plan.ingested).toBe(true);
    expect(plan.label).toBe("linux pipes");
    expect(plan.filename).toBe("linux_pipes.txt");
    expect(plan.seed).toContain("Teach me from this material (linux_pipes.txt)");
    expect(plan.seed).toContain("stdin | stdout");
  });
});

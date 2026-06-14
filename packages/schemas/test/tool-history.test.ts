import { describe, expect, test } from "bun:test";
import { ToolHistoryEntry } from "@tuitor/schemas";

// Tool-history context entry (adaptive-canvas scope §2 bug H1). The compact record of a tool call +
// outcome the assembler folds into context so the agent sees its own prior moves. Outcome mirrors the
// Dispatch ok/refusal/error vocabulary exactly.

describe("tool-history entry — compact tool-call record", () => {
  const base = {
    version: 1,
    method: "placeTrack",
    outcome: "ok",
    summary: 'under Subject "Rust"',
    argsDigest: "rust",
  };
  test("a recorded ok call parses", () => {
    expect(ToolHistoryEntry.safeParse(base).success).toBe(true);
  });
  test("each Dispatch outcome is accepted", () => {
    for (const outcome of ["ok", "refusal", "error"]) {
      expect(ToolHistoryEntry.safeParse({ ...base, outcome }).success).toBe(true);
    }
  });
  test("an unknown outcome is refused (the vocabulary is closed)", () => {
    expect(ToolHistoryEntry.safeParse({ ...base, outcome: "pending" }).success).toBe(false);
  });
  test("argsDigest is optional", () => {
    const { argsDigest, ...rest } = base;
    void argsDigest;
    expect(ToolHistoryEntry.safeParse(rest).success).toBe(true);
  });
  test("an unknown field is refused (strict — keeps the record compact)", () => {
    expect(ToolHistoryEntry.safeParse({ ...base, params: { a: 1 } }).success).toBe(false);
  });
  test("the wrong version literal is refused", () => {
    expect(ToolHistoryEntry.safeParse({ ...base, version: 2 }).success).toBe(false);
  });
});

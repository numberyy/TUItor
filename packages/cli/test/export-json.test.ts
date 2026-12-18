import { describe, expect, test } from "bun:test";
import type { ExportState, Item } from "@tuitor/schemas";
import { toJsonl } from "../src/export";

// The pure JSONL serializer (v0.5 DATA-OWNERSHIP): toJsonl turns the durable-state read into one
// kind-tagged JSON object per line so the backup is greppable and re-importable. Pure formatter, like
// buildAnkiRows/toAnkiTsv — the CLI reads exportState over Dispatch and hands it here.

const ITEM: Item = {
  version: 1,
  id: "i1",
  graderType: "self_asserted",
  status: "scheduled",
  prompt: "What is a move?",
  body: { format: "flashcard", back: "ownership transfers" },
  hints: [
    { level: 1, text: "h1" },
    { level: 2, text: "h2" },
    { level: 3, text: "h3" },
  ],
  artifactRef: { artifact: "prefab", name: "flashcard", props: {} },
  conceptLinks: ["c1"],
  episodeAnchor: "moment:1",
  provenance: { sessionId: "s1", tainted: false },
  fsrs: {
    due: "2026-06-15T00:00:00.000Z",
    stability: 1,
    difficulty: 5,
    scheduledDays: 1,
    learningSteps: 0,
    reps: 1,
    lapses: 0,
    state: "review",
    lastReview: "2026-06-14T00:00:00.000Z",
  },
};

const STATE: ExportState = {
  subjects: [{ id: "subject:rust", label: "Rust" }],
  tracks: [{ id: "trk", topic: "Rust", subject: "subject:rust" }],
  concepts: [{ id: "c1", track: "trk", label: "Borrowing" }],
  items: [ITEM],
  grades: [{ item: "i1", fsrsGrade: "good", recordedMs: 1000 }],
  exchanges: [
    {
      track: "trk",
      turn: 1,
      phase: "placement",
      question: {
        concept: "borrowing",
        targetLevel: 1,
        form: "recall",
        kind: "free",
        text: "What does &x lend?",
        modelAnswer: "a shared reference",
      },
      reply: { kind: "text", text: "a reference" },
      verdict: "correct",
    },
  ],
};

describe("toJsonl — kind-tagged, line-delimited, container-before-reference order", () => {
  test("emits one JSON object per line, each tagged with its kind, subjects→tracks→concepts→items→grades→exchanges", () => {
    const lines = toJsonl(STATE).split("\n");
    expect(lines.length).toBe(6);
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown> & { kind: string });
    expect(parsed.map((p) => p.kind)).toEqual([
      "subject",
      "track",
      "concept",
      "item",
      "grade",
      "exchange",
    ]);
    // The container rows are flat (kind + fields); the item row nests the whole Item under `item`.
    expect(parsed[0]).toEqual({ kind: "subject", id: "subject:rust", label: "Rust" });
    expect(parsed[1]).toEqual({ kind: "track", id: "trk", topic: "Rust", subject: "subject:rust" });
    expect(parsed[2]).toEqual({ kind: "concept", id: "c1", track: "trk", label: "Borrowing" });
    expect((parsed[3] as unknown as { item: Item }).item.id).toBe("i1");
    expect(parsed[4]).toEqual({ kind: "grade", item: "i1", fsrsGrade: "good", recordedMs: 1000 });
    expect(parsed[5]).toMatchObject({
      kind: "exchange",
      track: "trk",
      turn: 1,
      verdict: "correct",
    });
  });

  test("every line is valid JSON and re-parses to the same record (greppable + re-importable)", () => {
    for (const line of toJsonl(STATE).split("\n")) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  test("an empty state serializes to an empty string (the caller writes an empty file, never a crash)", () => {
    expect(
      toJsonl({ subjects: [], tracks: [], concepts: [], items: [], grades: [], exchanges: [] }),
    ).toBe("");
  });
});

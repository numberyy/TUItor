import { describe, expect, test } from "bun:test";
import type { TrackState } from "@tuitor/schemas";
import { PartialExplainExtractor } from "../src/stream-parser";
import { stateBlock } from "../src/turn-prompt";

describe("PartialExplainExtractor — incremental JSON explain streaming", () => {
  test("extracts explain text incrementally across arbitrary chunk boundaries and JSON escapes", () => {
    const chunks: string[] = [];
    const statuses: string[] = [];
    const ex = new PartialExplainExtractor(
      (d) => chunks.push(d),
      (s) => statuses.push(s),
    );
    const json = JSON.stringify({
      grade: { verdict: "correct" },
      explainConcept: "kv-reuse",
      explain: 'Paged KV avoids "reserved" waste:\n\tblock = tok // 16\n\\u2192 \\done',
      explainPicture: { kind: "blocks", caption: "x", rows: [] },
      question: {
        concept: "kv-reuse",
        text: "nested explain field should be ignored",
        explain: "NOT THIS",
      },
    });
    // Feed 3 chars at a time to stress-test split keys, split escapes, and split unicode.
    for (let i = 0; i < json.length; i += 3) {
      ex.push(json.slice(i, i + 3));
    }
    expect(chunks.join("")).toBe(
      'Paged KV avoids "reserved" waste:\n\tblock = tok // 16\n\\u2192 \\done',
    );
    expect(chunks.length).toBeGreaterThan(5);
    expect(statuses).toEqual(["Grading your answer…", "Building diagram…", "Preparing check…"]);
  });

  test("handles \\uXXXX unicode escapes split across chunks", () => {
    let out = "";
    const ex = new PartialExplainExtractor((d) => {
      out += d;
    });
    const raw = '{"explain":"O(n) \\u2192 O(log n)"}';
    for (const ch of raw) ex.push(ch);
    expect(out).toBe("O(n) → O(log n)");
  });
});

describe("3-Zone Cache-Invariant stateBlock layout", () => {
  const baseState = (): TrackState => ({
    track: "track:kv",
    topic: "KV cache",
    posture: "teach",
    targetLevel: 4,
    phase: "teach",
    placement: { asked: 0, length: 0 },
    final: { asked: 0, length: 0, left: [] },
    concepts: [
      { id: "kv-reuse", label: "KV reuse", level: 0 },
      { id: "paged", label: "Paged blocks", level: 0 },
    ],
    explainAllowed: ["kv-reuse", "paged"],
    exchanges: [
      {
        turn: 1,
        phase: "teach",
        turnKind: "teach",
        concept: "kv-reuse",
        explain: "Contiguous allocation wastes reserved tail.",
        reply: { kind: "text", text: "got it" },
      },
    ],
    preferences: [{ id: "p1", scope: "global", rule: "teach visually", createdAtMs: 1 }],
    anchors: [{ id: "a1", domain: "OS", summary: "knows page tables", updatedAtMs: 1 }],
    turns: 1,
    owed: true,
    endsIfCorrect: false,
    weakest: [],
  });

  test("keeps top prefix byte-identical across turns when concept levels change or new preferences are added mid-session", () => {
    const s1 = baseState();
    const frozen = { preferences: s1.preferences ?? [], anchors: s1.anchors ?? [] };
    const b1 = stateBlock(s1, frozen);

    // Turn 2: concept level advances AND learner adds a mid-session preference.
    const s2: TrackState = {
      ...s1,
      concepts: [
        { id: "kv-reuse", label: "KV reuse", level: 2 },
        { id: "paged", label: "Paged blocks", level: 0 },
      ],
      preferences: [
        ...(s1.preferences ?? []),
        { id: "p2", scope: "global", rule: "use real byte math", createdAtMs: 2 },
      ],
      exchanges: [
        ...s1.exchanges,
        {
          turn: 2,
          phase: "teach",
          turnKind: "teach",
          concept: "paged",
          explain: "Blocks allocate on demand.",
          reply: { kind: "text", text: "nice" },
        },
      ],
      turns: 2,
    };
    const b2 = stateBlock(s2, frozen);

    // Everything up through Exchange #1 in b1 is an EXACT prefix of b2 (maximizing prompt cache hits!).
    const prefixEnd = b1.indexOf("\n\nPhase:");
    expect(prefixEnd).toBeGreaterThan(50);
    expect(b2.startsWith(b1.slice(0, prefixEnd))).toBe(true);
    // And the newly added preference appears cleanly in the mutable tail!
    expect(b2).toContain("New preferences added during this session (honor these):");
    expect(b2).toContain("use real byte math");

    // Removing a preference or anchor mid-session immediately drops it from the prompt!
    const s3: TrackState = {
      ...s2,
      preferences: [{ id: "p2", scope: "global", rule: "use real byte math", createdAtMs: 2 }],
      anchors: [],
    };
    const b3 = stateBlock(s3, frozen);
    expect(b3).not.toContain("teach visually");
    expect(b3).not.toContain("knows page tables");
    expect(b3).toContain("use real byte math");
  });
});

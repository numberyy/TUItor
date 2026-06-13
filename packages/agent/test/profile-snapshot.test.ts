import { describe, expect, test } from "bun:test";
import type { DispatchResponse } from "@tuitor/schemas";
import {
  assemble,
  buildFrozenContext,
  fetchProfileSnapshot,
  type SnapshotReader,
} from "../src/index";

// The real profile snapshot (v0.2): fetched ONCE at session start, then frozen into the cached
// prefix for the whole session (ADR-0011). These tests prove the snapshot is a deterministic
// function of daemon state and that building the frozen context from it keeps the prefix
// byte-identical across turns — the byte-identical-prefix guarantee extended to the real snapshot
// path (no more v0.1 stub).

const ok = (value: unknown): DispatchResponse => ({
  protocolVersion: 1,
  callId: "c",
  elapsedMs: 0,
  result: { outcome: "ok", value },
});
const refusal = (): DispatchResponse => ({
  protocolVersion: 1,
  callId: "c",
  elapsedMs: 0,
  result: { outcome: "refusal", refusal: { refused: "x", reason: "no", permitted: [] } },
});

function item(id: string, concepts: string[]): unknown {
  return {
    version: 1,
    id,
    graderType: "deterministic",
    status: "scheduled",
    prompt: `Q ${id}`,
    body: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
    hints: [
      { level: 1, text: "h1" },
      { level: 2, text: "h2" },
      { level: 3, text: "h3" },
    ],
    artifactRef: { artifact: "prefab", name: "quiz", props: {} },
    conceptLinks: concepts,
    episodeAnchor: "moment:1",
    provenance: { sessionId: "s", tainted: false },
  };
}

// A reader stub: answers dueReviews with the given Items, mastery with a per-Concept number,
// `subjects` with the given Subject list (default empty → omits the Subjects block),
// `recentStruggles` with the given struggles (default empty → omits the struggle block), and
// `decayForecast` with the given forecast (default empty → omits the decay block).
function reader(
  due: unknown[],
  mastery: Record<string, number | undefined>,
  subjects: { id: string; label: string }[] = [],
  struggles: { item: string; prompt: string; grade: string }[] = [],
  forecast: { concept: string; retention: number; dropInDays: number }[] = [],
): SnapshotReader {
  return async (method, params) => {
    if (method === "dueReviews") return ok(due);
    if (method === "subjects") return ok({ subjects });
    if (method === "recentStruggles") return ok({ struggles });
    if (method === "decayForecast") return ok({ forecast });
    if (method === "mastery") {
      const c = params.concept as string;
      if (!(c in mastery)) return refusal();
      return ok({ concept: c, coverage: 1, retention: 0.5, mastery: mastery[c] });
    }
    return refusal();
  };
}

describe("fetchProfileSnapshot", () => {
  test("renders due count + per-Concept mastery, deterministically in dueReviews order", async () => {
    const due = [item("i1", ["c1"]), item("i2", ["c2"]), item("i3", ["c1"])];
    const snap = await fetchProfileSnapshot(reader(due, { c1: 0.6, c2: 0.3 }), 0);
    expect(snap).toBe("3 review(s) due\nc1: mastery 0.60\nc2: mastery 0.30");
  });

  test("an unexplored Concept (undefined mastery) renders as 'unexplored', never a fake 0", async () => {
    const due = [item("i1", ["c1"])];
    const snap = await fetchProfileSnapshot(reader(due, { c1: undefined }), 0);
    expect(snap).toBe("1 review(s) due\nc1: mastery unexplored");
  });

  test("a refused dueReviews degrades to a plain line, never a thrown session start", async () => {
    const read: SnapshotReader = async () => refusal();
    expect(await fetchProfileSnapshot(read, 0)).toBe("no review history yet");
  });

  test("the same daemon state yields a byte-identical snapshot string (cache-safe)", async () => {
    const due = [item("i1", ["c1"]), item("i2", ["c2"])];
    const a = await fetchProfileSnapshot(reader(due, { c1: 0.5, c2: 0.5 }), 0);
    const b = await fetchProfileSnapshot(reader(due, { c1: 0.5, c2: 0.5 }), 99);
    expect(a).toBe(b);
  });

  test("lists the Subjects the learner is studying (v0.4; ADR-0022), byte-stable", async () => {
    const due = [item("i1", ["c1"])];
    const subjects = [
      { id: "subject:rust", label: "Rust" },
      { id: "subject:linux", label: "Linux" },
    ];
    const snap = await fetchProfileSnapshot(reader(due, { c1: 0.6 }, subjects), 0);
    expect(snap).toBe(
      "1 review(s) due\nc1: mastery 0.60\n" +
        "Subjects you're studying (place a new Track under one with placeTrack, or name a new one):\n" +
        "- Rust (subject:rust)\n- Linux (subject:linux)",
    );
    // The Subjects block is part of the frozen prefix, so it must be byte-stable across reads.
    expect(snap).toBe(await fetchProfileSnapshot(reader(due, { c1: 0.6 }, subjects), 42));
  });

  test("no Subjects yet → the snapshot omits the Subjects block entirely", async () => {
    const due = [item("i1", ["c1"])];
    const snap = await fetchProfileSnapshot(reader(due, { c1: 0.6 }, []), 0);
    expect(snap).toBe("1 review(s) due\nc1: mastery 0.60");
  });

  test("lists what the learner recently struggled with (v0.4b; ADR-0018), byte-stable", async () => {
    const due = [item("i1", ["c1"])];
    const struggles = [
      { item: "i1", prompt: "Borrow or move?", grade: "again" },
      { item: "i2", prompt: "Drop order?", grade: "hard" },
    ];
    const snap = await fetchProfileSnapshot(reader(due, { c1: 0.6 }, [], struggles), 0);
    expect(snap).toBe(
      "1 review(s) due\nc1: mastery 0.60\n" +
        "Recently struggled (revisit these, don't re-teach from zero):\n" +
        "- Borrow or move? (graded again)\n- Drop order? (graded hard)",
    );
    // The struggle block is part of the frozen prefix, so it must be byte-stable across reads.
    expect(snap).toBe(await fetchProfileSnapshot(reader(due, { c1: 0.6 }, [], struggles), 42));
  });

  test("no recent struggles → the snapshot omits the struggle block entirely", async () => {
    const due = [item("i1", ["c1"])];
    const snap = await fetchProfileSnapshot(reader(due, { c1: 0.6 }, [], []), 0);
    expect(snap).toBe("1 review(s) due\nc1: mastery 0.60");
  });

  test("lists only the NEAR-TERM decaying Concepts (windowed), byte-stable with fixed-precision numbers", async () => {
    const due = [item("i1", ["c1"])];
    // c1 drops within the week (in the opener); c2 is 9+ days out — beyond the near-term window, so it
    // is NOT framed as "decaying soon" (the fix for the unbounded "every attempted Concept" block).
    const forecast = [
      { concept: "c1", retention: 0.684, dropInDays: 3.04 },
      { concept: "c2", retention: 0.512, dropInDays: 9.2 },
    ];
    const snap = await fetchProfileSnapshot(reader(due, { c1: 0.6 }, [], [], forecast), 0);
    expect(snap).toBe(
      "1 review(s) due\nc1: mastery 0.60\n" +
        "Decaying soon (revisit before they slip; cite the number):\n" +
        "- c1: retention 68%, drops below threshold in 3.0d",
    );
    // The decay block is part of the frozen prefix, so it must be byte-stable across reads — the
    // numbers are formatted at fixed precision here (rounded %, one-decimal days), the daemon pins
    // them to the wake nowMs and sorts them, so a re-read at another tick is byte-identical.
    expect(snap).toBe(await fetchProfileSnapshot(reader(due, { c1: 0.6 }, [], [], forecast), 42));
  });

  test("the decay opener is capped — at most 5 near-term Concepts feed the frozen prefix", async () => {
    const due = [item("i1", ["c1"])];
    // Eight Concepts all dropping within the window; only the soonest 5 (the daemon pre-sorts) lead the
    // opener, so this text block stays bounded in the frozen prefix like recentStruggles' LIMIT.
    const forecast = Array.from({ length: 8 }, (_, i) => ({
      concept: `c${i}`,
      retention: 0.5,
      dropInDays: i,
    }));
    const snap = await fetchProfileSnapshot(reader(due, { c1: 0.6 }, [], [], forecast), 0);
    const decayLines = snap.split("\n").filter((l) => l.startsWith("- c"));
    expect(decayLines).toHaveLength(5);
  });

  test("no predicted decay → the snapshot omits the decay block entirely", async () => {
    const due = [item("i1", ["c1"])];
    const snap = await fetchProfileSnapshot(reader(due, { c1: 0.6 }, [], [], []), 0);
    expect(snap).toBe("1 review(s) due\nc1: mastery 0.60");
  });
});

describe("the frozen prefix built from the real snapshot stays byte-identical across turns", () => {
  test("buildFrozenContext(snapshot) -> a prefix byte-equal across three turns and a Digest", async () => {
    const due = [item("i1", ["c1"])];
    const snapshot = await fetchProfileSnapshot(reader(due, { c1: 0.4 }), 0);
    const frozen = buildFrozenContext(snapshot);
    const canonical = (ms: { role: string; text: string }[]) => JSON.stringify(ms);

    const turn1 = assemble(frozen, [{ kind: "learner", text: "hi" }], 100_000);
    const turn2 = assemble(
      frozen,
      [
        { kind: "learner", text: "hi" },
        { kind: "tutor", text: "hello" },
      ],
      100_000,
    );
    const turn3 = assemble(
      frozen,
      [
        { kind: "learner", text: "hi" },
        { kind: "tutor", text: "hello" },
        {
          kind: "digest",
          digest: { version: 1, session: "s", reason: "idle", summaries: [], masteryDeltas: [] },
        },
      ],
      100_000,
    );
    expect(canonical(turn1.prefix)).toBe(canonical(turn2.prefix));
    expect(canonical(turn2.prefix)).toBe(canonical(turn3.prefix));
    // And the snapshot really is in the prefix (the session-stable block).
    expect(turn1.prefix[1]?.text).toContain("c1: mastery 0.40");
  });
});

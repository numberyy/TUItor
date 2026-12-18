import { describe, expect, test } from "bun:test";
import { DIGEST_VERSION, Digest, SessionPosture, StrugglePicture } from "@tuitor/schemas";

// The struggle picture schema (v0.2, doc 6 §4). Additive on the Digest (version stays 1). Every
// field of the struggle picture is optional so an evidence-free Digest carries no fabricated zeros.

describe("StrugglePicture is additive and all-optional", () => {
  test("an empty picture parses (no evidence is a valid picture)", () => {
    expect(StrugglePicture.parse({})).toEqual({});
  });

  test("a full stream+record picture round-trips", () => {
    const p = {
      recentBurst: { item: "i1", wrongResubmits: 3 },
      pauseProfile: { gaps: 4, longestGapMs: 12_000 },
      wrongStreaks: [{ item: "i1", streak: 2 }],
      hintDepth: [{ item: "i1", maxLevel: 3 }],
      immediateRevealRate: 0.5,
    };
    expect(StrugglePicture.parse(p)).toEqual(p);
  });

  test("a wrong-streak must be positive (a streak of 0 is not a streak)", () => {
    expect(() => StrugglePicture.parse({ wrongStreaks: [{ item: "i", streak: 0 }] })).toThrow();
  });

  test("hint depth is bounded to the 1–3 ladder", () => {
    expect(() => StrugglePicture.parse({ hintDepth: [{ item: "i", maxLevel: 4 }] })).toThrow();
  });

  test("immediate-reveal rate is a 0..1 fraction", () => {
    expect(() => StrugglePicture.parse({ immediateRevealRate: 1.5 })).toThrow();
  });
});

describe("Digest carries the optional struggle picture (version unchanged)", () => {
  const base = {
    version: DIGEST_VERSION,
    session: "s",
    reason: "mechanical_burst" as const,
    summaries: ["quiz q1 answered correctly"],
    masteryDeltas: [],
  };

  test("version is still 1 (additive, not a bump)", () => {
    expect(DIGEST_VERSION).toBe(1);
  });

  test("a Digest with no struggle parses (v0.1 shape unchanged)", () => {
    expect(Digest.parse(base).struggle).toBeUndefined();
  });

  test("a Digest with a struggle picture parses and keeps it", () => {
    const d = Digest.parse({
      ...base,
      struggle: { pauseProfile: { gaps: 2, longestGapMs: 9_000 } },
    });
    expect(d.struggle?.pauseProfile?.longestGapMs).toBe(9_000);
  });

  test("an unknown posture is refused (closed vocabulary, never a free-form intent)", () => {
    expect(SessionPosture.safeParse("explore").success).toBe(false);
  });
});

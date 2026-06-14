import { describe, expect, test } from "bun:test";
import {
  DIGEST_VERSION,
  Digest,
  SessionPosture,
  SetWakePolicyParams,
  StrugglePicture,
} from "@tuitor/schemas";

// Struggle picture + wake-policy override schemas (v0.2; prerequisites §2, doc 6 §4). Additive on
// the Digest (version stays 1). Every field of the struggle picture is optional so an evidence-
// free Digest carries no fabricated zeros. The wake-policy override map is keyed by the closed
// EventKind vocabulary — an unknown kind is a parse failure (Refusal at Dispatch), never a silent
// no-op.

describe("StrugglePicture is additive and all-optional", () => {
  test("an empty picture parses (no evidence is a valid picture)", () => {
    expect(StrugglePicture.parse({})).toEqual({});
  });

  test("a full stream+record picture round-trips", () => {
    const p = {
      idleMs: 95_000,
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
    reason: "idle" as const,
    summaries: ["learner idle"],
    masteryDeltas: [],
  };

  test("version is still 1 (additive, not a bump)", () => {
    expect(DIGEST_VERSION).toBe(1);
  });

  test("a Digest with no struggle parses (v0.1 shape unchanged)", () => {
    expect(Digest.parse(base).struggle).toBeUndefined();
  });

  test("a Digest with a struggle picture parses and keeps it", () => {
    const d = Digest.parse({ ...base, struggle: { idleMs: 90_000 } });
    expect(d.struggle?.idleMs).toBe(90_000);
  });

  test("a Digest with no posture parses (the teaching default; existing journals unchanged)", () => {
    expect(Digest.parse(base).posture).toBeUndefined();
  });

  test("an opening Digest carries the answer/teach posture (G1)", () => {
    expect(Digest.parse({ ...base, posture: "answer" }).posture).toBe("answer");
    expect(Digest.parse({ ...base, posture: "teach" }).posture).toBe("teach");
  });

  test("an unknown posture is refused (closed vocabulary, never a free-form intent)", () => {
    expect(SessionPosture.safeParse("explore").success).toBe(false);
    expect(Digest.safeParse({ ...base, posture: "explore" }).success).toBe(false);
  });
});

describe("SetWakePolicyParams — overrides keyed by the closed EventKind vocabulary", () => {
  test("a partial override map over known kinds parses", () => {
    const p = SetWakePolicyParams.parse({
      overrides: {
        quiz_answered: { wake: "suppress" },
        learner_message: { wake: "coalesce", coalesceMs: 2000 },
      },
      reason: "withdrawing while the learner drills",
    });
    expect(p.overrides.quiz_answered?.wake).toBe("suppress");
    expect(p.overrides.learner_message?.coalesceMs).toBe(2000);
  });

  test("an unknown EventKind in the override map is refused (parse failure)", () => {
    expect(() =>
      SetWakePolicyParams.parse({ overrides: { not_a_kind: { wake: "suppress" } } }),
    ).toThrow();
  });

  test("an unknown wake behavior is refused (only immediate/coalesce/suppress)", () => {
    expect(() =>
      SetWakePolicyParams.parse({ overrides: { quiz_answered: { wake: "withdraw" } } }),
    ).toThrow();
  });

  test("coalesceMs must be positive when given", () => {
    expect(() =>
      SetWakePolicyParams.parse({
        overrides: { quiz_answered: { wake: "coalesce", coalesceMs: 0 } },
      }),
    ).toThrow();
  });

  test("an empty override map parses (clearing is a valid call)", () => {
    expect(SetWakePolicyParams.parse({ overrides: {} }).overrides).toEqual({});
  });
});

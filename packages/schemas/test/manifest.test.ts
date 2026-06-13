import { describe, expect, test } from "bun:test";
import { Capability, MANIFEST_VERSION, Manifest } from "@tuitor/schemas";

// Artifact manifest v1 depth (plans/09 part 2). The manifest is data, fully parseable without
// executing the module — the trust decision, the review UI, and the Floor all need it before
// any code runs. In v0.1 Prefabs carry it (ADR-0021). Every required field is load-bearing:
// `description` is the Floor's source text, so it must be present and non-empty; the version
// and capability enum are closed.

function makeManifest(overrides?: Record<string, unknown>): unknown {
  return {
    manifestVersion: MANIFEST_VERSION,
    name: "quiz",
    version: "1.0.0",
    description: "A multiple-choice question with one correct answer.",
    propsSchema: { type: "object" },
    events: [{ name: "answered", payloadSchema: { type: "object" } }],
    capabilities: ["none"],
    provenance: { sessionId: "s1", tainted: false },
    ...overrides,
  };
}

describe("Manifest — the happy path round-trips", () => {
  test("a valid prefab manifest parses", () => {
    const m = Manifest.parse(makeManifest());
    expect(Manifest.parse(m)).toEqual(m);
  });

  test("the optional generating prompt rides provenance when present", () => {
    const m = makeManifest({
      provenance: { sessionId: "s1", tainted: true, prompt: "make a quiz about borrowing" },
    });
    expect(Manifest.safeParse(m).success).toBe(true);
  });
});

describe("Manifest — every required field, omitted, is refused", () => {
  for (const field of [
    "manifestVersion",
    "name",
    "version",
    "description",
    "propsSchema",
    "events",
    "capabilities",
    "provenance",
  ]) {
    test(`omitting ${field} is refused`, () => {
      const { [field]: _dropped, ...rest } = makeManifest() as Record<string, unknown>;
      expect(Manifest.safeParse(rest).success).toBe(false);
    });
  }
});

describe("Manifest — field-level bounds", () => {
  test("the wrong manifest version is refused", () => {
    expect(Manifest.safeParse(makeManifest({ manifestVersion: 2 })).success).toBe(false);
  });

  test("an empty description is refused (it is the Floor's source text, ADR-0007)", () => {
    expect(Manifest.safeParse(makeManifest({ description: "" })).success).toBe(false);
  });

  test("an unknown capability is refused (the enum is closed)", () => {
    expect(Manifest.safeParse(makeManifest({ capabilities: ["network"] })).success).toBe(false);
  });

  test("an empty capabilities array is allowed (a component may request none explicitly)", () => {
    // The list models a set of requests; an empty list means "requests nothing", same as ['none'].
    expect(Manifest.safeParse(makeManifest({ capabilities: [] })).success).toBe(true);
  });

  test("provenance must carry its taint state", () => {
    expect(Manifest.safeParse(makeManifest({ provenance: { sessionId: "s1" } })).success).toBe(
      false,
    );
  });

  test("a declared event missing its payload schema is refused", () => {
    expect(Manifest.safeParse(makeManifest({ events: [{ name: "answered" }] })).success).toBe(
      false,
    );
  });
});

describe("Manifest — the optional admissionTest (v0.3 §1)", () => {
  test("a manifest with no admissionTest parses (render-only, trivially passes the functional gate)", () => {
    expect(Manifest.safeParse(makeManifest()).success).toBe(true);
  });

  test("an admissionTest with a scripted interaction sequence parses and round-trips", () => {
    const m = Manifest.parse(
      makeManifest({
        admissionTest: {
          interactions: [
            { emit: "answered", payload: { choice: 0 }, expectEmit: "scored" },
            { emit: "next", payload: null },
          ],
        },
      }),
    );
    expect(Manifest.parse(m)).toEqual(m);
  });

  test("expectEmit is optional on an interaction (a feed-only step is allowed)", () => {
    const m = makeManifest({ admissionTest: { interactions: [{ emit: "tick", payload: 1 }] } });
    expect(Manifest.safeParse(m).success).toBe(true);
  });

  test("an admissionTest missing its interactions array is refused", () => {
    expect(Manifest.safeParse(makeManifest({ admissionTest: {} })).success).toBe(false);
  });

  test("an interaction missing its required emit is refused", () => {
    expect(
      Manifest.safeParse(makeManifest({ admissionTest: { interactions: [{ payload: 1 }] } }))
        .success,
    ).toBe(false);
  });

  test("manifestVersion stays 1 with admissionTest present (the field is additive)", () => {
    const m = Manifest.parse(makeManifest({ admissionTest: { interactions: [] } }));
    expect(m.manifestVersion).toBe(MANIFEST_VERSION);
  });
});

describe("Capability — the closed enum the rung gate reads", () => {
  for (const cap of [
    "none",
    "tools",
    "prefabs",
    "graders",
    "scene-nodes",
    "skill-packs",
    "themes",
    "wake-policies",
  ]) {
    test(`${cap} is a member`, () => {
      expect(Capability.safeParse(cap).success).toBe(true);
    });
  }
  test("a non-member is refused", () => {
    expect(Capability.safeParse("filesystem").success).toBe(false);
  });
});

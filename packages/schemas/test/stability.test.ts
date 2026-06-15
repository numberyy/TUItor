import { describe, expect, test } from "bun:test";
import { Deprecated, StabilityTier } from "@tuitor/schemas";

// Deprecation metadata (roadmap 06 surface freeze; docs/STABILITY.md). The freeze turns
// additive-evolution into a published guarantee: a surface is MARKED deprecated, then removed only
// after one deprecation cycle. This marker is the schema the stability policy references.

describe("Deprecated — the deprecation marker the stability policy reads", () => {
  test("a full marker parses and round-trips", () => {
    const d = Deprecated.parse({
      deprecated: true,
      since: "1.0",
      removeAfter: "2.0",
      replacement: "SceneNode v2 variant",
      reason: "superseded by the additive successor",
    });
    expect(Deprecated.parse(d)).toEqual(d);
  });

  test("replacement and reason are optional (a bare announcement is valid)", () => {
    expect(
      Deprecated.safeParse({ deprecated: true, since: "1.0", removeAfter: "2.0" }).success,
    ).toBe(true);
  });

  test("deprecated must be the literal true (the marker only ever marks deprecation)", () => {
    expect(
      Deprecated.safeParse({ deprecated: false, since: "1.0", removeAfter: "2.0" }).success,
    ).toBe(false);
  });

  for (const field of ["since", "removeAfter"]) {
    test(`omitting ${field} is refused (the cycle needs both versions)`, () => {
      const full = { deprecated: true, since: "1.0", removeAfter: "2.0" } as Record<
        string,
        unknown
      >;
      const { [field]: _dropped, ...rest } = full;
      expect(Deprecated.safeParse(rest).success).toBe(false);
    });
  }

  test("an unknown field fails parse (the marker is strict)", () => {
    expect(
      Deprecated.safeParse({ deprecated: true, since: "1.0", removeAfter: "2.0", urgent: true })
        .success,
    ).toBe(false);
  });
});

describe("StabilityTier — the closed tier set a public surface declares", () => {
  for (const tier of ["experimental", "stable", "deprecated"]) {
    test(`${tier} is a member`, () => {
      expect(StabilityTier.safeParse(tier).success).toBe(true);
    });
  }
  test("a non-member is refused", () => {
    expect(StabilityTier.safeParse("frozen").success).toBe(false);
  });
});

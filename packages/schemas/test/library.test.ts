import { describe, expect, test } from "bun:test";
import { Component, MANIFEST_VERSION, Rung } from "@tuitor/schemas";

// Component library trust-ladder shapes (v0.3 prereqs §1/§5/§6, ADR-0014/0019). The Rung enum and
// Component row cross the Dispatch seam (search_components/get_component), so they are shared schema.
// The four rungs are closed and ordered; the snapshot/blessedMs fields are bless-time, so optional.

function makeManifest(): unknown {
  return {
    manifestVersion: MANIFEST_VERSION,
    name: "counter",
    version: "1.0.0",
    description: "A button that counts clicks.",
    propsSchema: { type: "object" },
    events: [{ name: "clicked", payloadSchema: { type: "object" } }],
    capabilities: ["none"],
    provenance: { sessionId: "s1", tainted: false },
  };
}

function makeComponent(overrides?: Record<string, unknown>): unknown {
  return {
    id: "counter@1.0.0",
    name: "counter",
    version: "1.0.0",
    rung: "quarantined",
    source: "export default function Counter() { return null; }",
    manifest: makeManifest(),
    birthSession: "s1",
    tainted: false,
    ...overrides,
  };
}

describe("Rung — the closed trust ladder (ADR-0014)", () => {
  for (const rung of ["quarantined", "approved", "blessed", "installed"]) {
    test(`${rung} is a member`, () => {
      expect(Rung.safeParse(rung).success).toBe(true);
    });
  }
  test("a non-member is refused (the ladder is closed)", () => {
    expect(Rung.safeParse("trusted").success).toBe(false);
  });
});

describe("Component — the library row crossing the Dispatch seam", () => {
  test("a quarantined component (no thumbnail, not blessed) round-trips", () => {
    const c = Component.parse(makeComponent());
    expect(Component.parse(c)).toEqual(c);
  });

  test("a blessed component carries its cells thumbnail and blessedMs", () => {
    const c = Component.parse(
      makeComponent({
        rung: "blessed",
        blessedMs: 1700,
        snapshot: { rows: [[{ char: "x", fg: "#fff", bg: "#000" }]] },
      }),
    );
    expect(Component.parse(c)).toEqual(c);
  });

  for (const field of [
    "id",
    "name",
    "version",
    "rung",
    "source",
    "manifest",
    "birthSession",
    "tainted",
  ]) {
    test(`omitting required ${field} is refused`, () => {
      const { [field]: _dropped, ...rest } = makeComponent() as Record<string, unknown>;
      expect(Component.safeParse(rest).success).toBe(false);
    });
  }

  test("an unknown rung is refused on the row", () => {
    expect(Component.safeParse(makeComponent({ rung: "trusted" })).success).toBe(false);
  });

  test("a malformed embedded manifest is refused", () => {
    expect(Component.safeParse(makeComponent({ manifest: { manifestVersion: 1 } })).success).toBe(
      false,
    );
  });
});

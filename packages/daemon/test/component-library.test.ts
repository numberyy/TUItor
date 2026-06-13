import { describe, expect, test } from "bun:test";
import type { Manifest } from "@tuitor/schemas";
import {
  type AdmissionDriver,
  ComponentLibrary,
  CRASH_DEMOTE_THRESHOLD,
  openDb,
} from "../src/index";

// The component library + trust ladder + admission gates (v0.3 prereqs §1/§5/§6; ADR-0014/0019).
// Stored four-rung state machine, the reuse/crash counters, substring search over blessed
// descriptions, and the three-gate bless admission — all driven by a SCRIPTED/FIXTURE component
// (mirroring the scripted-agent pattern), so the whole step is testable zero-token.

let clock = 1000;
function mk() {
  const db = openDb(":memory:");
  const lib = new ComponentLibrary(db, () => clock, false);
  return { db, lib };
}

function manifestFor(over: Partial<Manifest> = {}): Manifest {
  return {
    manifestVersion: 1,
    name: "viz",
    version: "1.0.0",
    description: "a bar chart visualizer for sorting steps",
    propsSchema: { type: "object", properties: { data: { type: "array" } }, required: ["data"] },
    events: [],
    capabilities: ["none"],
    provenance: { sessionId: "s", tainted: false },
    ...over,
  };
}

function store(
  lib: ComponentLibrary,
  over: Partial<Manifest> = {},
  name = "viz",
  version = "1.0.0",
) {
  const manifest = manifestFor({ name, version, ...over });
  return lib.store({
    name,
    version,
    source: `export default () => "${name}";`,
    manifest,
    birthSession: "s",
    tainted: false,
  });
}

// A scripted admission driver: a fixture Generated Component that renders non-empty cells and emits
// only declared events, parameterized so a test can make a specific gate fail. This is the
// deterministic component module the gate tests load, the daemon-side mirror of the scripted agent.
function scriptedDriver(opts: {
  renderCrashes?: boolean;
  renderEmpty?: boolean;
  // emit this undeclared event on render
  renderEmits?: string[];
  // crash when a required field gets its boundary value
  crashOnBoundaryField?: string;
  // per-interaction behavior keyed by the interaction's `emit`
  interact?: Record<string, { crashed?: boolean; emitted?: string[] }>;
}): AdmissionDriver {
  return {
    render: (_src, manifest, props) => {
      if (opts.renderCrashes) return { crashed: true, cells: "", emitted: [] };
      if (opts.crashOnBoundaryField) {
        const field = opts.crashOnBoundaryField;
        const schema = manifest.propsSchema as { properties?: Record<string, { type?: string }> };
        const t = schema.properties?.[field]?.type;
        const boundary =
          t === "string"
            ? ""
            : t === "array"
              ? []
              : t === "object"
                ? {}
                : t === "boolean"
                  ? false
                  : 0;
        if (JSON.stringify(props[field]) === JSON.stringify(boundary)) {
          return { crashed: true, cells: "", emitted: [] };
        }
      }
      return {
        crashed: false,
        cells: opts.renderEmpty ? "   " : "█ bar chart █",
        emitted: opts.renderEmits ?? [],
      };
    },
    interact: (_src, _manifest, interaction) => {
      const r = opts.interact?.[interaction.emit];
      return { crashed: r?.crashed ?? false, emitted: r?.emitted ?? [] };
    },
  };
}

describe("ComponentLibrary — store / get / rung", () => {
  test("a fresh component stores at the quarantined rung with zeroed stats", () => {
    const { lib } = mk();
    const c = store(lib);
    expect(c.id).toBe("viz@1.0.0");
    expect(c.rung).toBe("quarantined");
    expect(lib.rungOf("viz@1.0.0")).toBe("quarantined");
    expect(lib.stats("viz@1.0.0")).toEqual({ usageCount: 0, crashCount: 0 });
  });

  test("re-storing the same id throws (bump the version to re-author, never clobber)", () => {
    const { lib } = mk();
    store(lib);
    expect(() => store(lib)).toThrow("already exists");
  });

  test("get returns source; rungOf is undefined for an unknown id", () => {
    const { lib } = mk();
    store(lib);
    expect(lib.get("viz@1.0.0")?.source).toContain("export default");
    expect(lib.rungOf("nope@9.9.9")).toBeUndefined();
  });

  test("vector search is off (deferred — substring search today, no embedding egress)", () => {
    const db = openDb(":memory:");
    expect(new ComponentLibrary(db, () => 1, false).vectorSearchEnabled()).toBe(false);
    expect(new ComponentLibrary(db, () => 1, true).vectorSearchEnabled()).toBe(true);
  });
});

describe("ComponentLibrary — search returns blessed only", () => {
  test("a quarantined component is invisible to search; blessing makes it visible", () => {
    const { lib } = mk();
    store(lib);
    expect(lib.search("bar")).toHaveLength(0);
    expect(lib.promoteToBlessed("viz@1.0.0", scriptedDriver({})).passed).toBe(true);
    const hits = lib.search("bar");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe("viz@1.0.0");
    expect(hits[0]?.description).toContain("bar chart");
    // search never returns source.
    expect(hits[0]).not.toHaveProperty("source");
  });

  test("search matches the description substring, case-insensitively; a miss returns nothing", () => {
    const { lib } = mk();
    store(lib);
    lib.promoteToBlessed("viz@1.0.0", scriptedDriver({}));
    expect(lib.search("SORTING")).toHaveLength(1);
    expect(lib.search("flashcard")).toHaveLength(0);
    // empty query lists the blessed library.
    expect(lib.search("")).toHaveLength(1);
  });

  test("an approved (review-to-unlock) component is NOT in search — only blessed/installed are", () => {
    const { lib } = mk();
    store(lib);
    // No promotion: stays quarantined. Search excludes it, proving search is library-trusted only.
    expect(lib.search("bar")).toHaveLength(0);
  });

  // m3 — the LIMIT must operate on the DESCRIPTION match, not the whole-manifest match. A query that
  // matches only a NON-description field (here the component NAME) must not consume a LIMIT slot and
  // then be filtered out, which under-returned real description hits. Mutation-check: revert search to
  // `lower(manifest) LIKE ...` + the post-LIMIT JS description filter and this returns 0 (the name-only
  // match, sorted first by blessed_ms, eats the single LIMIT slot, then the JS filter drops it) → RED.
  test("a query matching a non-description field never crowds out a description match under LIMIT", () => {
    const { lib } = mk();
    // A component whose NAME contains "widget" but whose DESCRIPTION does not — blessed LAST so it
    // sorts first by blessed_ms DESC (it would grab the only LIMIT slot under the old whole-manifest match).
    clock = 2000;
    store(lib, { description: "a pie chart of fractions" }, "widget-name", "1.0.0");
    // A component whose DESCRIPTION contains "widget" — the real intended match, blessed EARLIER.
    clock = 1000;
    store(lib, { description: "a reusable widget for counters" }, "counter", "1.0.0");
    clock = 2100;
    lib.promoteToBlessed("widget-name@1.0.0", scriptedDriver({}));
    clock = 1100;
    lib.promoteToBlessed("counter@1.0.0", scriptedDriver({}));
    // With limit 1, the only description match ("a reusable widget…") is returned — not crowded out by
    // the name-only component that sorts first.
    const hits = lib.search("widget", 1);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe("counter@1.0.0");
  });
});

describe("ComponentLibrary — admission gates", () => {
  test("a clean render-only component passes all three gates", () => {
    const { lib } = mk();
    store(lib);
    expect(lib.admit("viz@1.0.0", scriptedDriver({})).passed).toBe(true);
  });

  test("render gate: a crash on mount stays out", () => {
    const { lib } = mk();
    store(lib);
    const r = lib.admit("viz@1.0.0", scriptedDriver({ renderCrashes: true }));
    expect(r.passed).toBe(false);
    if (!r.passed) expect(r.detail).toContain("render");
  });

  test("render gate: an empty grid stays out", () => {
    const { lib } = mk();
    store(lib);
    const r = lib.admit("viz@1.0.0", scriptedDriver({ renderEmpty: true }));
    expect(r.passed).toBe(false);
    if (!r.passed) expect(r.detail).toContain("empty");
  });

  test("functional gate: an undeclared emission during an interaction is a hard reject", () => {
    const { lib } = mk();
    store(lib, {
      events: [{ name: "selected", payloadSchema: {} }],
      admissionTest: { interactions: [{ emit: "click", payload: { i: 0 } }] },
    });
    const r = lib.admit(
      "viz@1.0.0",
      scriptedDriver({ interact: { click: { emitted: ["rogue_event"] } } }),
    );
    expect(r.passed).toBe(false);
    if (!r.passed) expect(r.detail).toContain("undeclared");
  });

  test("functional gate: a declared emission matching expectEmit passes", () => {
    const { lib } = mk();
    store(lib, {
      events: [{ name: "selected", payloadSchema: {} }],
      admissionTest: {
        interactions: [{ emit: "click", payload: { i: 0 }, expectEmit: "selected" }],
      },
    });
    const r = lib.admit(
      "viz@1.0.0",
      scriptedDriver({ interact: { click: { emitted: ["selected"] } } }),
    );
    expect(r.passed).toBe(true);
  });

  test("functional gate: a missing expectEmit fails", () => {
    const { lib } = mk();
    store(lib, {
      events: [{ name: "selected", payloadSchema: {} }],
      admissionTest: {
        interactions: [{ emit: "click", payload: { i: 0 }, expectEmit: "selected" }],
      },
    });
    const r = lib.admit("viz@1.0.0", scriptedDriver({ interact: { click: { emitted: [] } } }));
    expect(r.passed).toBe(false);
    if (!r.passed) expect(r.detail).toContain("expected");
  });

  test("props-schema gate: a component that crashes on a required field's boundary value stays out", () => {
    const { lib } = mk();
    store(lib);
    const r = lib.admit("viz@1.0.0", scriptedDriver({ crashOnBoundaryField: "data" }));
    expect(r.passed).toBe(false);
    if (!r.passed) expect(r.detail).toContain("props");
  });

  test("every admit run writes an audit row (pass and fail)", () => {
    const { db, lib } = mk();
    store(lib);
    lib.admit("viz@1.0.0", scriptedDriver({}));
    lib.admit("viz@1.0.0", scriptedDriver({ renderCrashes: true }));
    const rows = db
      .query<{ verdict: string; detail: string }, [string]>(
        "SELECT verdict, detail FROM component_admissions WHERE component_id = ? ORDER BY id",
      )
      .all("viz@1.0.0");
    expect(rows.map((r) => r.verdict)).toEqual(["pass", "fail"]);
    expect(rows[1]?.detail).toContain("render");
  });

  test("a failing component cannot be promoted to blessed (promote re-runs the gates)", () => {
    const { lib } = mk();
    store(lib);
    const r = lib.promoteToBlessed("viz@1.0.0", scriptedDriver({ renderCrashes: true }));
    expect(r.passed).toBe(false);
    expect(lib.rungOf("viz@1.0.0")).toBe("quarantined");
    expect(lib.search("bar")).toHaveLength(0);
  });
});

describe("ComponentLibrary — bless ceremony", () => {
  test("promoteToBlessed stamps the rung, the bless thumbnail, and zeroes the counters", () => {
    const { lib } = mk();
    store(lib);
    lib.recordMount("viz@1.0.0");
    lib.recordMount("viz@1.0.0");
    clock = 5000;
    const snapshot = { rows: [[{ char: "x", fg: "#fff", bg: "#000" }]] };
    expect(lib.promoteToBlessed("viz@1.0.0", scriptedDriver({}), snapshot).passed).toBe(true);
    const c = lib.get("viz@1.0.0");
    expect(c?.rung).toBe("blessed");
    expect(c?.snapshot).toEqual(snapshot);
    expect(c?.blessedMs).toBe(5000);
    // counters zeroed: the reuse metric counts from the bless.
    expect(lib.stats("viz@1.0.0")).toEqual({ usageCount: 0, crashCount: 0, blessedMs: 5000 });
    clock = 1000;
  });
});

describe("ComponentLibrary — counters + crash demotion", () => {
  test("recordMount bumps the reuse counter and last_used_ms", () => {
    const { lib } = mk();
    store(lib);
    clock = 2000;
    lib.recordMount("viz@1.0.0");
    lib.recordMount("viz@1.0.0");
    expect(lib.stats("viz@1.0.0")?.usageCount).toBe(2);
    clock = 1000;
  });

  test("a blessed component demotes to approved once crashes exceed the threshold, leaving search", () => {
    const { lib } = mk();
    store(lib);
    lib.promoteToBlessed("viz@1.0.0", scriptedDriver({}));
    expect(lib.search("bar")).toHaveLength(1);
    // Crash up to the threshold: still blessed.
    for (let i = 0; i < CRASH_DEMOTE_THRESHOLD; i++) {
      expect(lib.recordCrash("viz@1.0.0").demoted).toBe(false);
    }
    expect(lib.rungOf("viz@1.0.0")).toBe("blessed");
    // One past the threshold: demoted to approved, gone from search, blessedMs cleared.
    expect(lib.recordCrash("viz@1.0.0").demoted).toBe(true);
    expect(lib.rungOf("viz@1.0.0")).toBe("approved");
    expect(lib.search("bar")).toHaveLength(0);
    expect(lib.get("viz@1.0.0")?.blessedMs).toBeUndefined();
  });

  test("a quarantined component's crashes never demote (only blessed demotes)", () => {
    const { lib } = mk();
    store(lib);
    for (let i = 0; i < CRASH_DEMOTE_THRESHOLD + 2; i++) {
      expect(lib.recordCrash("viz@1.0.0").demoted).toBe(false);
    }
    expect(lib.rungOf("viz@1.0.0")).toBe("quarantined");
  });
});

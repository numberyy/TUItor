import { describe, expect, test } from "bun:test";
import type { Manifest } from "@tuitor/schemas";
import {
  type AdmissionDriver,
  ComponentLibrary,
  CRASH_DEMOTE_THRESHOLD,
  openDb,
} from "../src/index";

// The component library + trust ladder + admission gates (v0.3 prereqs §1/§5/§6; ADR-0014/0019).
// Stored four-rung state machine, the reuse/crash counters, FTS5 search over mountable components'
// name + description + manifest keywords (substring fallback on FTS5-less builds), and the
// three-gate bless admission — all driven by a SCRIPTED/FIXTURE component (mirroring the
// scripted-agent pattern), so the whole step is testable zero-token.

let clock = 1000;
function mk() {
  const db = openDb(":memory:");
  const lib = new ComponentLibrary(db, () => clock, false);
  return { db, lib };
}

// The substring FALLBACK path, pinned via the injectable ftsEnabled — what an FTS5-less SQLite
// build degrades to (db.ts loadFts). The degradation ladder must still land somewhere useful.
function mkFallback() {
  const db = openDb(":memory:");
  const lib = new ComponentLibrary(db, () => clock, false, false);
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
  tainted = false,
) {
  const manifest = manifestFor({ name, version, ...over });
  return lib.store({
    name,
    version,
    source: `export default () => "${name}";`,
    manifest,
    birthSession: "s",
    tainted,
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

  test("vector search is off (deferred — lexical FTS/substring search today, no embedding egress)", () => {
    const db = openDb(":memory:");
    expect(new ComponentLibrary(db, () => 1, false).vectorSearchEnabled()).toBe(false);
    expect(new ComponentLibrary(db, () => 1, true).vectorSearchEnabled()).toBe(true);
  });

  test("the FTS5 probe is live on this build; the injectable pin forces the substring fallback", () => {
    const db = openDb(":memory:");
    expect(new ComponentLibrary(db, () => 1, false).ftsSearchEnabled()).toBe(true);
    expect(new ComponentLibrary(db, () => 1, false, false).ftsSearchEnabled()).toBe(false);
  });
});

// Search visibility must agree with what mount allows (the live search/mount coherence gap: search
// returned [] over 13 stored, MOUNTABLE components, so the agent re-generated what it already had).
// Visible: blessed/installed, plus clean-origin quarantined (a Trusted session mounts those un-gated).
// Excluded: tainted-origin quarantined (mounting one triggers the review gate — steering the agent
// into that friction is worse than a fresh generate) and persisted approved (= demoted-for-crashing).
describe("ComponentLibrary — search visibility follows mount", () => {
  test("a clean-origin quarantined component IS visible, carrying its rung; bless updates the rung", () => {
    const { lib } = mk();
    store(lib);
    // Quarantined but clean-origin: mountable in a Trusted session, so search must surface it.
    const before = lib.search("bar");
    expect(before).toHaveLength(1);
    expect(before[0]?.id).toBe("viz@1.0.0");
    expect(before[0]?.rung).toBe("quarantined");
    expect(before[0]?.description).toContain("bar chart");
    // search never returns source.
    expect(before[0]).not.toHaveProperty("source");
    expect(lib.promoteToBlessed("viz@1.0.0", scriptedDriver({})).passed).toBe(true);
    const after = lib.search("bar");
    expect(after).toHaveLength(1);
    expect(after[0]?.rung).toBe("blessed");
  });

  test("a tainted-origin quarantined component is EXCLUDED (its mount would hit the review gate)", () => {
    const { lib } = mk();
    store(lib, { provenance: { sessionId: "s", tainted: true } }, "viz", "1.0.0", true);
    expect(lib.search("bar")).toHaveLength(0);
    // The empty-query listing excludes it too.
    expect(lib.search("")).toHaveLength(0);
  });

  test("search matches the description substring, case-insensitively; a miss returns nothing", () => {
    const { lib } = mk();
    store(lib);
    lib.promoteToBlessed("viz@1.0.0", scriptedDriver({}));
    expect(lib.search("SORTING")).toHaveLength(1);
    expect(lib.search("flashcard")).toHaveLength(0);
    // empty query lists the library.
    expect(lib.search("")).toHaveLength(1);
  });

  test("tier ordering: a blessed hit ranks above a quarantined hit even on a weaker text match", () => {
    const { lib } = mk();
    // The quarantined component matches BOTH query terms (the stronger bm25 match)…
    store(lib, { description: "a pendulum swing sandbox" }, "swing-draft");
    // …the blessed one matches only "pendulum" — reviewed code still wins the ranking.
    store(lib, { description: "a pendulum period chart" }, "period-chart");
    lib.promoteToBlessed("period-chart@1.0.0", scriptedDriver({}));
    const hits = lib.search("pendulum swing");
    expect(hits.map((h) => [h.id, h.rung])).toEqual([
      ["period-chart@1.0.0", "blessed"],
      ["swing-draft@1.0.0", "quarantined"],
    ]);
  });

  // m3, FTS edition — under FTS a NAME hit is a legitimate result (that is the point: the name
  // "pendulum-swing-ascii" should answer "pendulum swing"), but the bm25 column weights rank a
  // DESCRIPTION hit above a name-only hit (the description is the reuse contract the agent sees),
  // so under LIMIT the description match still wins the slot. The original m3 guarantee (a
  // non-description match must never consume a LIMIT slot and then be filtered out) is pinned on
  // the substring fallback path below.
  test("a query matching only a component's name ranks below a description match under LIMIT", () => {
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

// The FTS5 layer (live-dogfood gap: substring search missed "pendulum swing animation" →
// pendulum-swing-ascii, so reuse-before-generate rarely fired and the library never compounded).
// Tokenized + porter-stemmed + prefix-matched over name/description/keywords, bm25-ranked.
describe("ComponentLibrary — FTS search quality", () => {
  function blessPendulum(lib: ComponentLibrary) {
    store(
      lib,
      { description: "an ascii-art pendulum that swings under gravity" },
      "pendulum-swing-ascii",
    );
    lib.promoteToBlessed("pendulum-swing-ascii@1.0.0", scriptedDriver({}));
  }

  test("a multi-word query hits a stored component by its description terms", () => {
    const { lib } = mk();
    blessPendulum(lib);
    // "animation" appears nowhere stored; "pendulum" and "swing" (stemmed from "swings") do — the
    // OR-of-prefix-terms match must still fire on the partial overlap.
    const hits = lib.search("pendulum swing animation");
    expect(hits.map((h) => h.id)).toEqual(["pendulum-swing-ascii@1.0.0"]);
  });

  test("porter stemming: 'swinging pendulum' finds the component whose description says 'swings'", () => {
    const { lib } = mk();
    blessPendulum(lib);
    expect(lib.search("swinging pendulum").map((h) => h.id)).toEqual([
      "pendulum-swing-ascii@1.0.0",
    ]);
  });

  test("a hyphenated NAME is tokenized: 'ascii pendulum' matches even a terse description", () => {
    const { lib } = mk();
    store(lib, { description: "a physics toy" }, "pendulum-swing-ascii");
    lib.promoteToBlessed("pendulum-swing-ascii@1.0.0", scriptedDriver({}));
    expect(lib.search("ascii pendulum").map((h) => h.id)).toEqual(["pendulum-swing-ascii@1.0.0"]);
  });

  test("manifest keywords are indexed: the birth prompt and declared event names both match", () => {
    const { lib } = mk();
    store(
      lib,
      {
        description: "a spinning top rendered in block art",
        events: [{ name: "spin_complete", payloadSchema: {} }],
        provenance: { sessionId: "s", tainted: false, prompt: "ANIMATE A SPINNING BEYBLADE" },
      },
      "top-spinner",
    );
    lib.promoteToBlessed("top-spinner@1.0.0", scriptedDriver({}));
    // The prompt is index-only signal…
    expect(lib.search("beyblade").map((h) => h.id)).toEqual(["top-spinner@1.0.0"]);
    // …and so are the declared event names.
    expect(lib.search("spin complete").map((h) => h.id)).toEqual(["top-spinner@1.0.0"]);
    // The hit still carries only the description — never the keywords or the prompt.
    expect(lib.search("beyblade")[0]?.description).toBe("a spinning top rendered in block art");
  });

  test("ranking: the component matching more of the query's terms comes first", () => {
    const { lib } = mk();
    blessPendulum(lib);
    store(lib, { description: "a bar chart of pendulum periods" }, "period-chart");
    lib.promoteToBlessed("period-chart@1.0.0", scriptedDriver({}));
    // Both match "pendulum"; only one also matches "swing" — bm25 puts it first.
    const hits = lib.search("pendulum swing");
    expect(hits.map((h) => h.id)).toEqual(["pendulum-swing-ascii@1.0.0", "period-chart@1.0.0"]);
  });

  test("clean quarantined components ARE FTS-visible with their rung; tainted-origin stay out; a miss returns []", () => {
    const { lib } = mk();
    store(
      lib,
      { description: "an ascii-art pendulum that swings under gravity" },
      "pendulum-swing-ascii",
    );
    store(
      lib,
      {
        description: "a tainted pendulum toy",
        provenance: { sessionId: "s", tainted: true },
      },
      "pendulum-tainted",
      "1.0.0",
      true,
    );
    // Clean-origin quarantined: mountable un-gated in a Trusted session, so search surfaces it —
    // rung attached so the agent knows it is reusing its own unreviewed draft.
    const hits = lib.search("pendulum swing");
    expect(hits.map((h) => [h.id, h.rung])).toEqual([
      ["pendulum-swing-ascii@1.0.0", "quarantined"],
    ]);
    // Tainted-origin quarantined: a perfect term match must NOT surface it (its mount would trigger
    // the review gate — worse friction than a fresh generate).
    expect(lib.search("tainted toy").map((h) => h.id)).toEqual([]);
    expect(lib.search("flashcard deck")).toHaveLength(0);
  });

  test("FTS tier ordering: bm25 ranks within a tier, never across tiers", () => {
    const { lib } = mk();
    // Quarantined matches both terms; blessed matches one — the blessed hit still leads.
    store(lib, { description: "an ascii pendulum that swings" }, "swing-draft");
    store(lib, { description: "a pendulum period chart" }, "period-chart");
    lib.promoteToBlessed("period-chart@1.0.0", scriptedDriver({}));
    expect(lib.search("pendulum swings").map((h) => [h.id, h.rung])).toEqual([
      ["period-chart@1.0.0", "blessed"],
      ["swing-draft@1.0.0", "quarantined"],
    ]);
  });

  test("learner-typed punctuation is never parsed as FTS5 query syntax", () => {
    const { lib } = mk();
    blessPendulum(lib);
    // Unbalanced quote + operators — would be a syntax error if passed raw to MATCH.
    expect(lib.search('pendulum" AND (NOT').map((h) => h.id)).toEqual([
      "pendulum-swing-ascii@1.0.0",
    ]);
    // A punctuation-only query has no indexable term: answered by the substring path, honestly [].
    expect(lib.search("??? ***")).toHaveLength(0);
  });

  test("a whitespace-only query IS the empty query: it lists the library, never a bogus LIKE miss", () => {
    const { lib } = mk();
    blessPendulum(lib);
    expect(lib.search("   ").map((h) => h.id)).toEqual(["pendulum-swing-ascii@1.0.0"]);
  });

  test("ordering is stable: bm25 ties break by blessed_ms then id, deterministically", () => {
    const { lib } = mk();
    // Identical text in every indexed column → identical bm25 → the id tiebreak decides. Stored and
    // blessed at the SAME clock so blessed_ms cannot break the tie either.
    store(lib, { description: "a venn diagram of two sets" }, "venn-b");
    store(lib, { description: "a venn diagram of two sets" }, "venn-a");
    lib.promoteToBlessed("venn-b@1.0.0", scriptedDriver({}));
    lib.promoteToBlessed("venn-a@1.0.0", scriptedDriver({}));
    expect(lib.search("venn diagram").map((h) => h.id)).toEqual(["venn-a@1.0.0", "venn-b@1.0.0"]);
    // The empty-query listing carries the same tiebreak.
    expect(lib.search("").map((h) => h.id)).toEqual(["venn-a@1.0.0", "venn-b@1.0.0"]);
  });

  test("constructor backfill: rows stored by a fallback-path library become FTS-searchable", () => {
    const { db, lib } = mkFallback();
    store(
      lib,
      { description: "an ascii-art pendulum that swings under gravity" },
      "pendulum-swing-ascii",
    );
    lib.promoteToBlessed("pendulum-swing-ascii@1.0.0", scriptedDriver({}));
    // The fallback library never wrote the index — a multi-word query misses on it…
    expect(lib.search("pendulum swing animation")).toHaveLength(0);
    // …but a later FTS-enabled library over the SAME db backfills and finds the row.
    const upgraded = new ComponentLibrary(db, () => clock, false);
    expect(upgraded.ftsSearchEnabled()).toBe(true);
    expect(upgraded.search("pendulum swing animation").map((h) => h.id)).toEqual([
      "pendulum-swing-ascii@1.0.0",
    ]);
  });
});

// The substring FALLBACK (an FTS5-less SQLite build; db.ts loadFts probe). The degradation ladder
// lands somewhere useful: the old case-insensitive description-substring semantics, kept whole.
describe("ComponentLibrary — substring fallback path", () => {
  test("case-insensitive description substring still matches; a miss returns []", () => {
    const { lib } = mkFallback();
    store(lib);
    lib.promoteToBlessed("viz@1.0.0", scriptedDriver({}));
    expect(lib.search("SORTING")).toHaveLength(1);
    expect(lib.search("bar chart")).toHaveLength(1);
    expect(lib.search("flashcard")).toHaveLength(0);
    expect(lib.search("")).toHaveLength(1);
  });

  // m3, original form — on the fallback path a name-only match is NOT a hit at all, so it must
  // never consume a LIMIT slot and then be filtered out (which under-returned description hits).
  test("m3: a name-only match never crowds out a description match under LIMIT", () => {
    const { lib } = mkFallback();
    clock = 2000;
    store(lib, { description: "a pie chart of fractions" }, "widget-name", "1.0.0");
    clock = 1000;
    store(lib, { description: "a reusable widget for counters" }, "counter", "1.0.0");
    clock = 2100;
    lib.promoteToBlessed("widget-name@1.0.0", scriptedDriver({}));
    clock = 1100;
    lib.promoteToBlessed("counter@1.0.0", scriptedDriver({}));
    const hits = lib.search("widget", 1);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe("counter@1.0.0");
    clock = 1000;
  });

  test("ordering is stable: blessed_ms ties break by id", () => {
    const { lib } = mkFallback();
    store(lib, { description: "a venn diagram of two sets" }, "venn-b");
    store(lib, { description: "a venn diagram of two sets" }, "venn-a");
    lib.promoteToBlessed("venn-b@1.0.0", scriptedDriver({}));
    lib.promoteToBlessed("venn-a@1.0.0", scriptedDriver({}));
    expect(lib.search("venn").map((h) => h.id)).toEqual(["venn-a@1.0.0", "venn-b@1.0.0"]);
    expect(lib.search("").map((h) => h.id)).toEqual(["venn-a@1.0.0", "venn-b@1.0.0"]);
  });

  test("a whitespace-only query lists the library on the fallback path too", () => {
    const { lib } = mkFallback();
    store(lib);
    lib.promoteToBlessed("viz@1.0.0", scriptedDriver({}));
    expect(lib.search("  ")).toHaveLength(1);
  });

  test("rung visibility matches the FTS path: clean quarantined in (tier-ranked last), tainted out", () => {
    const { lib } = mkFallback();
    // Clean quarantined matches the query; tainted quarantined matches too but must stay out.
    store(lib, { description: "a bar chart draft" }, "draft-chart");
    store(
      lib,
      {
        description: "a bar chart from a poisoned ingest",
        provenance: { sessionId: "s", tainted: true },
      },
      "poisoned-chart",
      "1.0.0",
      true,
    );
    store(lib, { description: "a bar chart of primes" }, "prime-chart");
    lib.promoteToBlessed("prime-chart@1.0.0", scriptedDriver({}));
    // Blessed first (tier), then the clean quarantined draft; the tainted-origin row never appears.
    expect(lib.search("bar chart").map((h) => [h.id, h.rung])).toEqual([
      ["prime-chart@1.0.0", "blessed"],
      ["draft-chart@1.0.0", "quarantined"],
    ]);
    // The empty-query listing carries the same visibility + tier ordering.
    expect(lib.search("").map((h) => h.id)).toEqual(["prime-chart@1.0.0", "draft-chart@1.0.0"]);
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
    // Still searchable (clean quarantined is mountable), but honestly at the quarantined rung —
    // the failed promotion must not have moved it.
    expect(lib.search("bar").map((h) => h.rung)).toEqual(["quarantined"]);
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

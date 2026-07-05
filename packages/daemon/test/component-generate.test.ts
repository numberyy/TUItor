import { describe, expect, test } from "bun:test";
import type { DispatchResponse, Manifest } from "@tuitor/schemas";
import { type AdmissionDriver, ComponentLibrary, Dispatch, openDb, Registrar } from "../src/index";
import { req } from "./helpers";

// generate → quarantined → componentSource (review) → blessComponent (v0.3 prereqs §1/§3/§6/§7;
// ADR-0014/0019). The agent authors (generateComponent stores at the quarantined rung after the static
// accident scan); the human reviews the source (componentSource) and blesses (blessComponent re-runs the
// admission gates through the injected driver, then promotes). No agent path climbs the ladder.

const cleanDriver: AdmissionDriver = {
  render: () => ({ crashed: false, cells: "█ widget █", emitted: [] }),
  interact: () => ({ crashed: false, emitted: [] }),
};

// A driver that crashes the render gate — the bless must Refuse (gates are load-bearing).
const crashingDriver: AdmissionDriver = {
  render: () => ({ crashed: true, cells: "", emitted: [] }),
  interact: () => ({ crashed: false, emitted: [] }),
};

function mk(driver?: AdmissionDriver) {
  const db = openDb(":memory:");
  const d = new Dispatch(db, undefined, driver ? { admissionDriver: driver } : {});
  const lib = new ComponentLibrary(db, () => 1, false);
  return { db, d, lib };
}

function openSession(db: ReturnType<typeof openDb>, session: string, tainted = false) {
  const reg = new Registrar(db, () => 1);
  if (!db.query<{ id: string }, []>("SELECT id FROM tracks WHERE id = 't'").get()) {
    reg.openTrack("t", "Rust", session, false);
  }
  reg.openSession(session, "t", tainted);
}

function manifestFor(name: string, version: string): Manifest {
  return {
    manifestVersion: 1,
    name,
    version,
    description: "a small widget",
    propsSchema: { type: "object", properties: {}, required: [] },
    events: [],
    capabilities: ["none"],
    provenance: { sessionId: "s", tainted: false },
  };
}

function ok(r: DispatchResponse): unknown {
  expect(r.result.outcome).toBe("ok");
  if (r.result.outcome !== "ok") throw new Error("expected ok");
  return r.result.value;
}
function refusal(r: DispatchResponse) {
  expect(r.result.outcome).toBe("refusal");
  if (r.result.outcome !== "refusal") throw new Error("expected refusal");
  return r.result.refusal;
}

const GOOD_SOURCE = `import { BoxRenderable } from "@opentui/core";\nexport default ({ container, ctx }) => container.add(new BoxRenderable(ctx, {}));`;

describe("generateComponent", () => {
  test("stores a fresh component at the quarantined rung after the static accident scan", () => {
    const { db, d, lib } = mk();
    openSession(db, "s");
    const v = ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    ) as { id: string; rung: string };
    expect(v.id).toBe("viz@1.0.0");
    expect(v.rung).toBe("quarantined");
    expect(lib.rungOf("viz@1.0.0")).toBe("quarantined");
  });

  test("the static accident scan rejects an import outside the allowlist (accident, not security)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const r = refusal(
      d.handle(
        req(
          "generateComponent",
          {
            source: `import { readFileSync } from "node:fs";\nexport default () => null;`,
            manifest: manifestFor("bad", "1.0.0"),
          },
          10,
          "c0",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("generateComponent");
    expect(r.reason).toContain("node:fs");
  });

  test("re-authoring the same name@version is Refused (bump the version; never clobber a reviewed row)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    const r = refusal(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.reason).toContain("already exists");
    // Refusal ergonomics (live-dogfood): the refusal STEERS — it names the next FREE version (an agent
    // once probed 1.0.1→1.0.4 blindly, one refused call per guess) and reminds that a stored component
    // mounts directly by name@version, no regeneration. Both moves also ride `permitted`.
    expect(r.reason).toContain("1.0.1");
    expect(r.reason).toContain("mount it directly");
    expect(r.permitted.map((a) => a.method)).toEqual([
      "mount",
      "generateComponent",
      "searchComponents",
    ]);
    expect(r.permitted[0]?.description).toContain('name:"viz", version:"1.0.0"');
    expect(r.permitted[1]?.description).toContain("1.0.1");
  });

  // The next-free-version steer is computed from the LIBRARY, not by bumping the collided id: with
  // 1.0.0 AND 1.0.1 stored, naming 1.0.1 would send the agent straight into a second collision — the
  // exact turn-burning loop the steer exists to kill. The refusal must name 1.0.2 and list both rows.
  test("the already-exists steer names the next free version ABOVE every stored one, not the collided+1", () => {
    const { db, d } = mk();
    openSession(db, "s");
    for (const [i, version] of ["1.0.0", "1.0.1"].entries()) {
      ok(
        d.handle(
          req(
            "generateComponent",
            { source: GOOD_SOURCE, manifest: manifestFor("viz", version) },
            10 + i,
            `c${i}`,
            "s",
          ),
        ),
      );
    }
    const r = refusal(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          12,
          "c2",
          "s",
        ),
      ),
    );
    expect(r.reason).toContain('stored versions of "viz": 1.0.0, 1.0.1');
    expect(r.reason).toContain("use version 1.0.2");
    expect(r.permitted.find((a) => a.method === "generateComponent")?.description).toContain(
      "1.0.2",
    );
  });

  // Manifest.version is a free-form string: when no stored version parses as semver there is no honest
  // next number to name, so the refusal steers without inventing one (and drops the re-author
  // alternative rather than carrying a fabricated version the library might still collide on).
  test("a non-semver collision steers honestly without inventing a next version", () => {
    const { db, d } = mk();
    openSession(db, "s");
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "beta") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    const r = refusal(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "beta") },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.reason).toContain("already exists");
    expect(r.reason).toContain("pick a version not listed above");
    expect(r.permitted.map((a) => a.method)).toEqual(["mount", "searchComponents"]);
  });

  test("a component generated in a tainted session carries the session's taint provenance", () => {
    const { db, d, lib } = mk();
    openSession(db, "s", true);
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    expect(lib.get("viz@1.0.0")?.tainted).toBe(true);
  });
});

describe("componentSource — the bless review payload", () => {
  test("returns the full source + manifest + rung for the human review; unknown id Refuses", () => {
    const { db, d } = mk();
    openSession(db, "s");
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    const c = ok(
      d.handle(req("componentSource", { id: "viz@1.0.0" }, 11, "c1", "s", "renderer")),
    ) as {
      source: string;
      rung: string;
    };
    expect(c.source).toBe(GOOD_SOURCE);
    expect(c.rung).toBe("quarantined");
    refusal(d.handle(req("componentSource", { id: "nope@9.9.9" }, 12, "c2", "s", "renderer")));
  });
});

describe("blessComponent — the human-only promote (driver re-run in tests; stored-verdict in prod, M2)", () => {
  test("on passing gates it promotes a quarantined component to blessed", () => {
    const { db, d, lib } = mk(cleanDriver);
    openSession(db, "s");
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    const v = ok(
      d.handle(req("blessComponent", { id: "viz@1.0.0" }, 11, "c1", "s", "renderer")),
    ) as {
      rung: string;
    };
    expect(v.rung).toBe("blessed");
    expect(lib.rungOf("viz@1.0.0")).toBe("blessed");
  });

  test("a component that fails the admission gates is Refused, never blessed", () => {
    const { db, d, lib } = mk(crashingDriver);
    openSession(db, "s");
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    const r = refusal(
      d.handle(req("blessComponent", { id: "viz@1.0.0" }, 11, "c1", "s", "renderer")),
    );
    expect(r.refused).toBe("blessComponent");
    // The crashing driver's gate verdict (render: crashed) is carried into the bless refusal.
    expect(r.reason).toContain("crashed");
    expect(lib.rungOf("viz@1.0.0")).toBe("quarantined");
  });

  // M2: with no injected driver (the SHIPPED binary), bless does NOT always-Refuse — it verifies the
  // admission verdict the live renderer stored. With none stored, it Refuses honestly ("no admission on
  // record"), never silently passes, and the renderer-side recordAdmission path makes it functional.
  test("with no admission driver, bless verifies the STORED admission verdict (functional in the shipped binary)", () => {
    const { db, d, lib } = mk(); // no injected driver — the production path
    openSession(db, "s");
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    // No admission recorded yet: bless Refuses honestly (never a silent pass), naming the missing gate run.
    const r = refusal(
      d.handle(req("blessComponent", { id: "viz@1.0.0" }, 11, "c1", "s", "renderer")),
    );
    expect(r.reason).toContain("no admission gate result on record");
    expect(lib.rungOf("viz@1.0.0")).toBe("quarantined");
    // The live renderer records a PASSING admission verdict (recordAdmission) — bless then promotes.
    ok(
      d.handle(
        req(
          "recordAdmission",
          { id: "viz@1.0.0", result: { passed: true } },
          12,
          "c2",
          "s",
          "renderer",
        ),
      ),
    );
    const v = ok(
      d.handle(req("blessComponent", { id: "viz@1.0.0" }, 13, "c3", "s", "renderer")),
    ) as { rung: string };
    expect(v.rung).toBe("blessed");
    expect(lib.rungOf("viz@1.0.0")).toBe("blessed");
  });

  // M2: a stored admission that PASSED but ran against an EARLIER source cannot bless a since-changed
  // component (the staleness guard the driver re-run path enforces, here on the stored-verdict path).
  test("a stored PASS against a since-changed source does not bless (staleness guard)", () => {
    const { db, d, lib } = mk(); // production path
    openSession(db, "s");
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    ok(
      d.handle(
        req(
          "recordAdmission",
          { id: "viz@1.0.0", result: { passed: true } },
          11,
          "c1",
          "s",
          "renderer",
        ),
      ),
    );
    // The source changes under the same id (a direct library write stands in for a re-author at the
    // same id — the staleness the source-keyed admission guards against).
    db.query("UPDATE components SET source = ? WHERE id = ?").run("/* changed */", "viz@1.0.0");
    const r = refusal(
      d.handle(req("blessComponent", { id: "viz@1.0.0" }, 12, "c2", "s", "renderer")),
    );
    expect(r.reason).toContain("changed since");
    expect(lib.rungOf("viz@1.0.0")).toBe("quarantined");
  });

  // M2: a stored FAILING admission Refuses bless, carrying the gate detail.
  test("a stored FAIL admission Refuses bless (the gate verdict is load-bearing)", () => {
    const { db, d, lib } = mk(); // production path
    openSession(db, "s");
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    ok(
      d.handle(
        req(
          "recordAdmission",
          { id: "viz@1.0.0", result: { passed: false, detail: "render: empty grid" } },
          11,
          "c1",
          "s",
          "renderer",
        ),
      ),
    );
    const r = refusal(
      d.handle(req("blessComponent", { id: "viz@1.0.0" }, 12, "c2", "s", "renderer")),
    );
    expect(r.reason).toContain("render: empty grid");
    expect(lib.rungOf("viz@1.0.0")).toBe("quarantined");
  });

  // M2: recordAdmission is renderer-only — an agent-caller envelope is Refused (the agent never admits).
  test("recordAdmission refuses the agent caller (only the renderer runs the gates)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: GOOD_SOURCE, manifest: manifestFor("viz", "1.0.0") },
          10,
          "c0",
          "s",
        ),
      ),
    );
    const r = refusal(
      d.handle(
        req(
          "recordAdmission",
          { id: "viz@1.0.0", result: { passed: true } },
          11,
          "c1",
          "s",
          "agent",
        ),
      ),
    );
    expect(r.reason).toContain("renderer");
  });

  test("blessing an unknown id Refuses", () => {
    const { db, d } = mk(cleanDriver);
    openSession(db, "s");
    refusal(d.handle(req("blessComponent", { id: "ghost@1.0.0" }, 10, "c0", "s", "renderer")));
  });
});

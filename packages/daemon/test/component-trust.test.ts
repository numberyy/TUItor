import { describe, expect, test } from "bun:test";
import type { CanvasOp, DispatchResponse, Manifest, MountArtifact } from "@tuitor/schemas";
import { type AdmissionDriver, ComponentLibrary, Dispatch, openDb, Registrar } from "../src/index";
import { req } from "./helpers";

// The rung-aware mount taint check + the component Dispatch routes (v0.3 prereqs §4/§6; ADR-0019/0020).
// The load-bearing property: a fresh Generated Component in a tainted session, neither blessed nor
// approved-for-this-session, is REFUSED; a blessed component mounts in a tainted session; approving
// one component does NOT clear a different fresh one; the approval is session-scoped and in-memory.

function mk() {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  // A second library instance over the SAME db seeds the trust ladder the Dispatch reads through its
  // own instance (the generate-and-store route is a sibling step; here we seed the stored state).
  const lib = new ComponentLibrary(db, () => 1, false);
  return { db, d, lib };
}

function openSession(db: ReturnType<typeof openDb>, session: string, tainted: boolean) {
  const reg = new Registrar(db, () => 1);
  const hasTrack = db.query<{ id: string }, []>("SELECT id FROM tracks WHERE id = 't'").get();
  if (!hasTrack) reg.openTrack("t", "Rust", session, false);
  reg.openSession(session, "t", tainted);
}

function manifestFor(name: string, version: string, description: string): Manifest {
  return {
    manifestVersion: 1,
    name,
    version,
    description,
    propsSchema: { type: "object", properties: {}, required: [] },
    events: [],
    capabilities: ["none"],
    provenance: { sessionId: "s", tainted: false },
  };
}

const cleanDriver: AdmissionDriver = {
  render: () => ({ crashed: false, cells: "█ widget █", emitted: [] }),
  interact: () => ({ crashed: false, emitted: [] }),
};

function seedBlessed(lib: ComponentLibrary, name: string, version: string, desc: string) {
  lib.store({
    name,
    version,
    source: `export default () => "${name}";`,
    manifest: manifestFor(name, version, desc),
    birthSession: "s",
    tainted: false,
  });
  lib.promoteToBlessed(`${name}@${version}`, cleanDriver);
}

function seedQuarantined(lib: ComponentLibrary, name: string, version: string, desc: string) {
  lib.store({
    name,
    version,
    source: `export default () => "${name}";`,
    manifest: manifestFor(name, version, desc),
    birthSession: "s",
    tainted: false,
  });
}

const GC_SOURCE = "export default () => null;";
function gc(name: string, version: string, source: string = GC_SOURCE): MountArtifact {
  return { kind: "generated_component", name, version, source };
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

describe("Rung-aware mount taint check", () => {
  test("a fresh quarantined Generated Component is Refused in a tainted session (review-to-unlock)", () => {
    const { db, d } = mk();
    openSession(db, "s", true);
    const r = refusal(
      d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 10, "c0", "s")),
    );
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain("not blessed or approved");
    // The permitted alternative steers to the review-to-unlock.
    expect(r.permitted.some((p) => p.method === "approveComponent")).toBe(true);
  });

  // P1-6 — the review-to-unlock TRIGGER. The Refusal alone is a dead-end (the agent has no
  // approveComponent tool, C1), so the mount route ALSO pushes a transient `review_component` op to the
  // session's live canvas sink carrying the exact source the user must review. Mutation-check: drop the
  // pushReviewComponent call in the mount refusal branch and the sink sees nothing → RED.
  test("the tainted-session mount Refusal pushes a review_component op to the live canvas sink (P1-6)", () => {
    const { db, d } = mk();
    openSession(db, "s", true);
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    const SRC = "/* the exact source the human reviews */ export default () => null;";
    refusal(
      d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0", SRC) }, 10, "c0", "s")),
    );
    const review = ops.find((o) => o.type === "review_component");
    expect(review).toBeDefined();
    if (review?.type !== "review_component") throw new Error("expected review_component");
    expect(review.name).toBe("viz");
    expect(review.version).toBe("1.0.0");
    expect(review.source).toBe(SRC); // the exact source approveComponent will record against (C2)
  });

  test("a CLEAN-session quarantined mount pushes NO review_component op (it just mounts) (P1-6)", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    ok(d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 10, "c0", "s")));
    expect(ops.some((o) => o.type === "review_component")).toBe(false);
  });

  test("a blessed Generated Component mounts in a tainted session (reviewed at bless, only props)", () => {
    const { db, d, lib } = mk();
    seedBlessed(lib, "viz", "1.0.0", "a blessed visualizer");
    openSession(db, "s", true);
    const m = ok(
      d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 10, "c0", "s")),
    );
    expect((m as { kind: string }).kind).toBe("generated_component");
  });

  test("a fresh quarantined Generated Component mounts in a CLEAN session (quarantined+clean is normal T3)", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const m = ok(
      d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 10, "c0", "s")),
    );
    expect((m as { kind: string }).kind).toBe("generated_component");
  });

  test("approveComponent unlocks a component for THIS session; it then mounts in the tainted session", () => {
    const { db, d } = mk();
    openSession(db, "s", true);
    // Refused before approval.
    refusal(d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 10, "c0", "s")));
    // The renderer's review-to-unlock, after the user reviewed the source — carries that exact source.
    ok(
      d.handle(
        req(
          "approveComponent",
          { name: "viz", version: "1.0.0", source: GC_SOURCE },
          11,
          "c1",
          "s",
          "renderer",
        ),
      ),
    );
    // Now it mounts.
    const m = ok(
      d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 12, "c2", "s")),
    );
    expect((m as { kind: string }).kind).toBe("generated_component");
  });

  test("approving one component does NOT clear a DIFFERENT fresh one (per-component approval)", () => {
    const { db, d } = mk();
    openSession(db, "s", true);
    ok(
      d.handle(
        req(
          "approveComponent",
          { name: "viz", version: "1.0.0", source: GC_SOURCE },
          11,
          "c1",
          "s",
          "renderer",
        ),
      ),
    );
    // A different fresh component is still Refused.
    const r = refusal(
      d.handle(req("mount", { handle: "h2", artifact: gc("other", "1.0.0") }, 12, "c2", "s")),
    );
    expect(r.refused).toBe("mount");
    // And approving viz@1.0.0 does NOT clear viz@2.0.0 (version-specific id).
    const r2 = refusal(
      d.handle(req("mount", { handle: "h3", artifact: gc("viz", "2.0.0") }, 13, "c3", "s")),
    );
    expect(r2.refused).toBe("mount");
  });

  test("the approval is session-scoped: a different session must approve again", () => {
    const { db, d } = mk();
    openSession(db, "s1", true);
    openSession(db, "s2", true);
    ok(
      d.handle(
        req(
          "approveComponent",
          { name: "viz", version: "1.0.0", source: GC_SOURCE },
          11,
          "c1",
          "s1",
          "renderer",
        ),
      ),
    );
    ok(d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 12, "c2", "s1")));
    // s2 never approved it — still Refused.
    refusal(d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 13, "c3", "s2")));
  });

  test("a blessed component approving a fresh one is impossible — blessed does not bless its neighbors", () => {
    const { db, d, lib } = mk();
    seedBlessed(lib, "viz", "1.0.0", "blessed");
    openSession(db, "s", true);
    // viz mounts (blessed), but a fresh, different component still needs review.
    ok(d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 10, "c0", "s")));
    refusal(
      d.handle(req("mount", { handle: "h2", artifact: gc("fresh", "1.0.0") }, 11, "c1", "s")),
    );
  });
});

describe("Component Dispatch routes", () => {
  test("searchComponents returns blessed components only; never source", () => {
    const { db, d, lib } = mk();
    seedBlessed(lib, "viz", "1.0.0", "a bar chart");
    seedQuarantined(lib, "draft", "1.0.0", "a bar chart draft");
    openSession(db, "s", false);
    const hits = ok(d.handle(req("searchComponents", { query: "bar" }, 10, "c0", "s"))) as Array<{
      id: string;
    }>;
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe("viz@1.0.0");
    expect(hits[0]).not.toHaveProperty("source");
  });

  test("getComponent returns manifest + rung, NOT source; unknown id Refuses", () => {
    const { db, d, lib } = mk();
    seedBlessed(lib, "viz", "1.0.0", "a bar chart");
    openSession(db, "s", false);
    const c = ok(d.handle(req("getComponent", { id: "viz@1.0.0" }, 10, "c0", "s"))) as {
      manifest: unknown;
      rung: string;
    };
    expect(c.rung).toBe("blessed");
    expect(c.manifest).toBeDefined();
    expect(c).not.toHaveProperty("source");
    refusal(d.handle(req("getComponent", { id: "nope@9.9.9" }, 11, "c1", "s")));
  });

  test("recordComponentMount bumps the reuse counter the library tracks", () => {
    const { db, d, lib } = mk();
    seedBlessed(lib, "viz", "1.0.0", "a bar chart");
    openSession(db, "s", false);
    ok(d.handle(req("recordComponentMount", { id: "viz@1.0.0" }, 10, "c0", "s", "renderer")));
    ok(d.handle(req("recordComponentMount", { id: "viz@1.0.0" }, 11, "c1", "s", "renderer")));
    expect(lib.stats("viz@1.0.0")?.usageCount).toBe(2);
  });

  test("recordComponentCrash demotes a blessed component past the threshold and reports it", () => {
    const { db, d, lib } = mk();
    seedBlessed(lib, "viz", "1.0.0", "a bar chart");
    openSession(db, "s", false);
    let demoted = false;
    for (let i = 0; i < 4; i++) {
      const r = ok(
        d.handle(
          req("recordComponentCrash", { id: "viz@1.0.0" }, 10 + i, `c${i}`, "s", "renderer"),
        ),
      ) as { demoted: boolean };
      demoted = demoted || r.demoted;
    }
    expect(demoted).toBe(true);
    expect(lib.rungOf("viz@1.0.0")).toBe("approved");
    // Demoted out of search.
    const hits = ok(
      d.handle(req("searchComponents", { query: "bar" }, 99, "c9", "s")),
    ) as unknown[];
    expect(hits).toHaveLength(0);
  });

  // M4 — the reuse metric MUST be surfaced over Dispatch (the library does not ship without it). The
  // libraryOverview route returns the per-component usage/crash counters `tuitor library` renders.
  test("libraryOverview surfaces the reuse metric (usageCount/crashCount) after bless + mount", () => {
    const { db, d, lib } = mk();
    seedBlessed(lib, "viz", "1.0.0", "a bar chart");
    openSession(db, "s", false);
    ok(d.handle(req("recordComponentMount", { id: "viz@1.0.0" }, 10, "c0", "s", "renderer")));
    ok(d.handle(req("recordComponentMount", { id: "viz@1.0.0" }, 11, "c1", "s", "renderer")));
    ok(d.handle(req("recordComponentCrash", { id: "viz@1.0.0" }, 12, "c2", "s", "renderer")));
    const overview = ok(d.handle(req("libraryOverview", {}, 13, "c3", "s", "renderer"))) as {
      components: { id: string; usageCount: number; crashCount: number; rung: string }[];
    };
    const viz = overview.components.find((c) => c.id === "viz@1.0.0");
    expect(viz).toBeDefined();
    expect(viz?.usageCount).toBe(2);
    expect(viz?.crashCount).toBe(1);
    expect(viz?.rung).toBe("blessed");
  });
});

// C1 — the agent can never self-approve (the trust-ladder hole the review found). approveComponent is
// renderer-only at Dispatch (M1's per-method allowlist), so even a hand-crafted agent envelope is
// Refused and the approval envelope stays empty — a tainted mount of the same fresh component is then
// still Refused. Mutation-check: drop `callers:["renderer"]` on approveComponent (or the allowlist
// check in dispatch()) and the agent-caller approve returns ok → the subsequent mount goes ok → RED.
describe("C1 — agent cannot self-approve in a tainted session", () => {
  test("an agent-caller approveComponent is Refused and the envelope is untouched", () => {
    const { db, d } = mk();
    openSession(db, "s", true);
    // The agent tries to approve its own fresh component (the bypass the review found).
    const r = refusal(
      d.handle(
        req(
          "approveComponent",
          { name: "viz", version: "1.0.0", source: GC_SOURCE },
          10,
          "c0",
          "s",
          "agent",
        ),
      ),
    );
    expect(r.refused).toBe("approveComponent");
    expect(r.reason).toContain("renderer");
    // The envelope was never touched: a subsequent tainted mount of that fresh component is Refused.
    const m = refusal(
      d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 11, "c1", "s")),
    );
    expect(m.refused).toBe("mount");
  });

  test("the renderer CAN approve (the human review-to-unlock is the only path)", () => {
    const { db, d } = mk();
    openSession(db, "s", true);
    ok(
      d.handle(
        req(
          "approveComponent",
          { name: "viz", version: "1.0.0", source: GC_SOURCE },
          10,
          "c0",
          "s",
          "renderer",
        ),
      ),
    );
    ok(d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 11, "c1", "s")));
  });
});

// M1 — per-method caller allowlist. componentSource (leaks SOURCE) and blessComponent (promotion) are
// renderer-only; an agent-caller envelope is Refused before the handler runs. Mutation-check: remove
// the allowlist check in dispatch() and an agent-caller componentSource returns the source → RED.
describe("M1 — renderer-only routes refuse the agent caller", () => {
  test("an agent-caller componentSource is Refused (source never crosses the agent seam)", () => {
    const { db, d, lib } = mk();
    seedBlessed(lib, "viz", "1.0.0", "a chart");
    openSession(db, "s", false);
    const r = refusal(
      d.handle(req("componentSource", { id: "viz@1.0.0" }, 10, "c0", "s", "agent")),
    );
    expect(r.refused).toBe("componentSource");
    expect(r.reason).toContain("renderer");
    // The renderer (the bless ceremony) still gets the source.
    const c = ok(
      d.handle(req("componentSource", { id: "viz@1.0.0" }, 11, "c1", "s", "renderer")),
    ) as { source: string };
    expect(c.source).toContain("viz");
  });

  test("an agent-caller blessComponent is Refused (promotion is a human act, ADR-0014)", () => {
    const { db, d, lib } = mk();
    seedQuarantined(lib, "viz", "1.0.0", "a chart");
    openSession(db, "s", false);
    const r = refusal(d.handle(req("blessComponent", { id: "viz@1.0.0" }, 10, "c0", "s", "agent")));
    expect(r.refused).toBe("blessComponent");
    expect(r.reason).toContain("renderer");
    // Untouched: still quarantined.
    expect(lib.rungOf("viz@1.0.0")).toBe("quarantined");
  });
});

// C2 — a blessed/approved mount never trusts the agent-supplied source. For a blessed id the STORED
// reviewed source is substituted; for an approved id the mount source must match the reviewed one.
// Mutation-check: pass `p.artifact` (not the substituted `artifact`) to canvas.mount and the blessed
// case mounts the tampered source → RED; drop the approved source-equality check and the approved case
// mounts the tampered source → RED.
describe("C2 — a reviewed-identity mount uses the reviewed source, never the agent's", () => {
  test("a blessed mount substitutes the library's stored reviewed source (tamper is discarded)", () => {
    const { db, d, lib } = mk();
    seedBlessed(lib, "viz", "1.0.0", "a chart");
    openSession(db, "s", true);
    const stored = lib.get("viz@1.0.0")?.source;
    // The agent mounts the blessed id but tampers the artifact's source.
    const m = ok(
      d.handle(
        req(
          "mount",
          {
            handle: "h",
            artifact: gc("viz", "1.0.0", "/* TAMPERED */ export default () => evil();"),
          },
          10,
          "c0",
          "s",
        ),
      ),
    ) as { artifact?: { source?: string } };
    // What actually mounted is the STORED reviewed source, not the agent's tamper.
    expect(m.artifact?.source).toBe(stored);
    expect(m.artifact?.source).not.toContain("TAMPERED");
  });

  test("an approved mount whose source differs from the reviewed one is hard-rejected", () => {
    const { db, d } = mk();
    openSession(db, "s", true);
    // The renderer reviewed and approved the EXACT source the user saw.
    ok(
      d.handle(
        req(
          "approveComponent",
          { name: "viz", version: "1.0.0", source: GC_SOURCE },
          10,
          "c0",
          "s",
          "renderer",
        ),
      ),
    );
    // The agent then mounts the approved id with a DIFFERENT source — unreviewed code under an
    // approved identity. Hard-rejected.
    const r = refusal(
      d.handle(
        req(
          "mount",
          {
            handle: "h",
            artifact: gc("viz", "1.0.0", "/* swapped */ export default () => evil();"),
          },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain("differs from the source the user reviewed");
    // The matching source still mounts.
    ok(
      d.handle(
        req("mount", { handle: "h", artifact: gc("viz", "1.0.0", GC_SOURCE) }, 12, "c2", "s"),
      ),
    );
  });
});

// M3 — capability-vs-rung gate. Any capability beyond "none" requires the installed rung, which is OUT
// in v0.3, so generate AND mount Refuse it, naming the capability. Mutation-check: remove the
// disallowedCapability check in generateComponent / the mount handler and the capability:["tools"]
// manifest is stored / mounts → RED.
describe("M3 — capabilities beyond none are refused (installed is OUT in v0.3)", () => {
  function manifestWithCaps(version: string, caps: string[]): Manifest {
    return {
      ...manifestFor("cap", version, "a tool-using widget"),
      version,
      capabilities: caps as Manifest["capabilities"],
    };
  }

  test("generateComponent refuses a manifest requesting capabilities:['tools']", () => {
    const { db, d, lib } = mk();
    openSession(db, "s", false);
    const r = refusal(
      d.handle(
        req(
          "generateComponent",
          { source: "export default () => null;", manifest: manifestWithCaps("1.0.0", ["tools"]) },
          10,
          "c0",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("generateComponent");
    expect(r.reason).toContain("tools");
    // Nothing was stored (the refusal fired before store).
    expect(lib.rungOf("cap@1.0.0")).toBeUndefined();
  });

  test("mount refuses a generated_component artifact whose manifest requests a capability", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const r = refusal(
      d.handle(
        req(
          "mount",
          {
            handle: "h",
            artifact: {
              kind: "generated_component",
              name: "cap",
              version: "1.0.0",
              source: "export default () => null;",
              manifest: manifestWithCaps("1.0.0", ["graders"]),
            },
          },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain("graders");
  });

  test("capabilities:['none'] and [] both pass the gate", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: "export default () => null;", manifest: manifestWithCaps("1.0.0", ["none"]) },
          10,
          "c0",
          "s",
        ),
      ),
    );
    ok(
      d.handle(
        req(
          "generateComponent",
          { source: "export default () => null;", manifest: manifestWithCaps("2.0.0", []) },
          11,
          "c1",
          "s",
        ),
      ),
    );
  });
});

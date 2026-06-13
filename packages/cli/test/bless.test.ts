import { describe, expect, test } from "bun:test";
import { type AdmissionDriver, Dispatch, openDb, Registrar } from "@tuitor/daemon";
import { type DispatchResponse, PROTOCOL_VERSION } from "@tuitor/schemas";
import { type BlessCaller, runBless } from "../src/bless";

// `tuitor bless <id>` (v0.3 prereqs §6/§7; ADR-0014/0019). Zero-token: the command drives an in-process
// Dispatch behind its injected caller seam — no socket, no TTY. These prove the ceremony shows the source
// for the load-bearing human review, blesses ONLY on the human's "yes" (and after the gates pass), and
// refuses to promote a gate-failing component or to act on a declined review.

const cleanDriver: AdmissionDriver = {
  render: () => ({ crashed: false, cells: "█ widget █", emitted: [] }),
  interact: () => ({ crashed: false, emitted: [] }),
};
const crashingDriver: AdmissionDriver = {
  render: () => ({ crashed: true, cells: "", emitted: [] }),
  interact: () => ({ crashed: false, emitted: [] }),
};

const SOURCE = `import { BoxRenderable } from "@opentui/core";\nexport default ({ container, ctx }) => container.add(new BoxRenderable(ctx, {}));`;

function manifest(name: string, version: string) {
  return {
    manifestVersion: 1 as const,
    name,
    version,
    description: "a blessable widget",
    propsSchema: { type: "object", properties: {}, required: [] },
    events: [],
    capabilities: ["none" as const],
    provenance: { sessionId: "s", tainted: false },
  };
}

// Stand a Dispatch with the given driver, seed a quarantined component in a clean session, and hand back
// the bless caller seam (the in-process send) plus the Dispatch so a test can assert the final rung.
function setup(driver?: AdmissionDriver) {
  const db = openDb(":memory:");
  const d = new Dispatch(db, undefined, driver ? { admissionDriver: driver } : {});
  const reg = new Registrar(db, () => 1);
  reg.openTrack("t", "Rust", "s", false);
  reg.openSession("s", "t", false);
  let n = 0;
  const send = (method: string, params: Record<string, unknown>): Promise<DispatchResponse> =>
    Promise.resolve(
      d.handle({
        protocolVersion: PROTOCOL_VERSION,
        callId: `bless-test-${n++}`,
        caller: "renderer",
        method,
        params,
        context: { nowMs: 1, session: "s" },
      }),
    );
  // Author the quarantined component the bless ceremony will review.
  d.handle({
    protocolVersion: PROTOCOL_VERSION,
    callId: "gen",
    caller: "agent",
    method: "generateComponent",
    params: { source: SOURCE, manifest: manifest("viz", "1.0.0") },
    context: { nowMs: 1, session: "s" },
  });
  const caller = async () => ({ send: send as BlessCaller, close: () => {} });
  return { d, caller };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) }, out, err };
}

function rungOf(d: Dispatch, id: string): string | undefined {
  // Read the rung straight from the library through a getComponent route over the same Dispatch.
  const r = d.handle({
    protocolVersion: PROTOCOL_VERSION,
    callId: "rung",
    caller: "renderer",
    method: "componentSource",
    params: { id },
    context: { nowMs: 1, session: "s" },
  });
  return r.result.outcome === "ok" ? (r.result.value as { rung: string }).rung : undefined;
}

describe("tuitor bless", () => {
  test("shows the source for review and blesses on the human's yes (gates pass)", async () => {
    const { d, caller } = setup(cleanDriver);
    const sink = io();
    await runBless("viz@1.0.0", {}, { caller, io: sink.io, confirm: async () => true });
    // The review payload showed the source for the load-bearing human review (ADR-0019).
    const shown = sink.out.join("");
    expect(shown).toContain("--- source ---");
    expect(shown).toContain("BoxRenderable");
    expect(shown).toContain("blessed viz@1.0.0.");
    expect(rungOf(d, "viz@1.0.0")).toBe("blessed");
  });

  test("a declined review does NOT bless (promotion is the human's act)", async () => {
    const { d, caller } = setup(cleanDriver);
    const sink = io();
    await runBless("viz@1.0.0", {}, { caller, io: sink.io, confirm: async () => false });
    expect(sink.out.join("")).toContain("not blessed.");
    expect(rungOf(d, "viz@1.0.0")).toBe("quarantined");
  });

  test("a gate-failing component is refused even on a yes — the gates are load-bearing", async () => {
    const { d, caller } = setup(crashingDriver);
    const sink = io();
    await runBless("viz@1.0.0", {}, { caller, io: sink.io, confirm: async () => true });
    expect(sink.err.join("")).toContain("bless refused");
    expect(rungOf(d, "viz@1.0.0")).toBe("quarantined");
  });

  test("an unknown component is reported, never blessed", async () => {
    const { caller } = setup(cleanDriver);
    const sink = io();
    await runBless("ghost@9.9.9", {}, { caller, io: sink.io, confirm: async () => true });
    expect(sink.err.join("")).toContain("cannot bless ghost@9.9.9");
  });
});

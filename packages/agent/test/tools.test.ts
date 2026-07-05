import { describe, expect, test } from "bun:test";
import { MANIFEST_VERSION, type Manifest } from "@tuitor/schemas";
import { callTool, TUTORING_TOOLS, zodToTypebox } from "../src/index";
import { HINTS } from "./helpers";

// The T3 component tools (v0.3 prereqs §3/§6): generate_component, search_components, get_component —
// thin shims over Dispatch. Each names a Dispatch move and validates the model's args before emitting
// one (callTool). These prove the shim mapping + the reuse-before-generate ORDERING (search_components
// advertised before generate_component) + provider-portable schemas. There is deliberately NO
// approve_component tool (C1): approving a component for a tainted session is the human review-to-
// unlock, never an agent move (ADR-0014/0019/0020) — the test below pins that absence.

function tool(method: string) {
  const t = TUTORING_TOOLS.find((x) => x.method === method);
  if (!t) throw new Error(`tool ${method} missing from TUTORING_TOOLS`);
  return t;
}

function manifest(): Manifest {
  return {
    manifestVersion: MANIFEST_VERSION,
    name: "counter",
    version: "1.0.0",
    description: "A button that counts clicks.",
    propsSchema: { type: "object", properties: {}, required: [] },
    events: [{ name: "clicked", payloadSchema: { type: "object" } }],
    capabilities: ["none"],
    provenance: { sessionId: "s1", tainted: false },
  };
}

describe("T3 component tools — Dispatch shims", () => {
  test("searchComponents maps to its Dispatch move", () => {
    expect(callTool(tool("searchComponents"), { query: "bar chart" })).toEqual({
      kind: "dispatch",
      call: { method: "searchComponents", params: { query: "bar chart" } },
    });
  });

  test("getComponent maps to its Dispatch move", () => {
    expect(callTool(tool("getComponent"), { id: "viz@1.0.0" })).toEqual({
      kind: "dispatch",
      call: { method: "getComponent", params: { id: "viz@1.0.0" } },
    });
  });

  test("generateComponent maps source + manifest to its Dispatch move", () => {
    const m = manifest();
    const move = callTool(tool("generateComponent"), {
      source: "export default () => null;",
      manifest: m,
    });
    expect(move).toEqual({
      kind: "dispatch",
      call: {
        method: "generateComponent",
        params: { source: "export default () => null;", manifest: m },
      },
    });
  });

  // C1: the agent must NEVER have approveComponent. Approving a quarantined component for a tainted
  // session is the renderer's human review-to-unlock; an agent tool would let a tainted session
  // self-approve its own fresh component and mount unreviewed code under the trust ladder. (Dispatch
  // also refuses an agent-caller approveComponent envelope — this pins the tool list itself.)
  test("there is NO approveComponent tool (review-to-unlock is a human act, C1/ADR-0019)", () => {
    const methods = TUTORING_TOOLS.map((t) => t.method);
    expect(methods).not.toContain("approveComponent");
  });

  test("generateComponent refuses a malformed manifest at the runtime checkpoint (no move emitted)", () => {
    expect(() =>
      callTool(tool("generateComponent"), {
        source: "x",
        manifest: { manifestVersion: 1, name: "x" },
      }),
    ).toThrow();
  });

  test("reuse-before-generate ordering: searchComponents is advertised BEFORE generateComponent", () => {
    const methods = TUTORING_TOOLS.map((t) => t.method);
    expect(methods.indexOf("searchComponents")).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf("searchComponents")).toBeLessThan(methods.indexOf("generateComponent"));
  });

  test("there is NO bless or promote tool (climbing the ladder is a human act, ADR-0014)", () => {
    const methods = TUTORING_TOOLS.map((t) => t.method);
    expect(methods).not.toContain("blessComponent");
    expect(methods).not.toContain("promoteToBlessed");
    expect(methods).not.toContain("componentSource");
  });

  // The Syllabus tools (audit P0-3): the lesson-ARC layer wired to the daemon's proposeSyllabus/
  // ratifySyllabus/progressSyllabus routes. Each is a thin shim that names its Dispatch move; the agent
  // client fills `session` for proposeSyllabus from the connection (the tool params omit it).
  test("proposeSyllabus maps its args to the Dispatch move (session is filled by the client)", () => {
    expect(
      callTool(tool("proposeSyllabus"), { track: "rust", concepts: ["ownership", "borrows"] }),
    ).toEqual({
      kind: "dispatch",
      call: {
        method: "proposeSyllabus",
        params: { track: "rust", concepts: ["ownership", "borrows"] },
      },
    });
  });

  test("proposeSyllabus does NOT require session (the client adds it from the connection)", () => {
    // The tool schema omits `session` (mirroring how no tool names the session); a payload without it
    // validates, and the client injects it on emit. A bad shape (concepts not an array) still refuses.
    expect(() =>
      callTool(tool("proposeSyllabus"), { track: "rust", concepts: "ownership" }),
    ).toThrow();
  });

  test("ratifySyllabus maps approved-in-order to its Dispatch move", () => {
    expect(callTool(tool("ratifySyllabus"), { track: "rust", approved: ["ownership"] })).toEqual({
      kind: "dispatch",
      call: { method: "ratifySyllabus", params: { track: "rust", approved: ["ownership"] } },
    });
  });

  test("progressSyllabus maps a status transition to its Dispatch move", () => {
    expect(
      callTool(tool("progressSyllabus"), { track: "rust", concept: "ownership", status: "done" }),
    ).toEqual({
      kind: "dispatch",
      call: {
        method: "progressSyllabus",
        params: { track: "rust", concept: "ownership", status: "done" },
      },
    });
  });

  test("progressSyllabus rejects a status outside the untouched|in_progress|done vocabulary", () => {
    expect(() =>
      callTool(tool("progressSyllabus"), {
        track: "rust",
        concept: "ownership",
        status: "started",
      }),
    ).toThrow();
  });

  // mintMisconception (bug H3): the tool the propose-refusal names. It maps label + description + the
  // handle to its Dispatch move; the client fills `session` from the connection (the params omit it).
  test("mintMisconception maps label + description + track to its Dispatch move (session client-filled)", () => {
    expect(
      callTool(tool("mintMisconception"), {
        track: "track:rust",
        label: "borrow vs move",
        description: "conflated",
      }),
    ).toEqual({
      kind: "dispatch",
      call: {
        method: "mintMisconception",
        params: { track: "track:rust", label: "borrow vs move", description: "conflated" },
      },
    });
  });

  test("mintMisconception does NOT require session (the client adds it); a missing label refuses", () => {
    expect(() =>
      callTool(tool("mintMisconception"), { track: "t", label: "", description: "x" }),
    ).toThrow();
  });

  // placeTrack maps the Subject to its move; the daemon hands back the stable handle (bug H2) the agent
  // then threads through the curriculum routes — the tool itself just names the move.
  test("placeTrack maps the Subject to its Dispatch move", () => {
    expect(callTool(tool("placeTrack"), { subject: "Rust" })).toEqual({
      kind: "dispatch",
      call: { method: "placeTrack", params: { subject: "Rust" } },
    });
  });

  // The Scene walkthrough tools (audit P1-7): patch + advanceStep, the predict-then-reveal mechanism,
  // bound to the daemon's patch/advanceStep routes. Each is a thin shim naming its Dispatch move; the
  // client fills `session` from the connection (these are session-carrying routes).
  test("patch maps a JSON-Patch over a mounted Scene to its Dispatch move", () => {
    const patch = [{ op: "replace", path: "/root/spans/0/text", value: "revealed" }];
    expect(callTool(tool("patch"), { handle: "sc", patch })).toEqual({
      kind: "dispatch",
      call: { method: "patch", params: { handle: "sc", patch } },
    });
  });

  test("advanceStep maps a step-cursor move to its Dispatch move (-1 = base)", () => {
    expect(callTool(tool("advanceStep"), { handle: "sc", to: 1 })).toEqual({
      kind: "dispatch",
      call: { method: "advanceStep", params: { handle: "sc", to: 1 } },
    });
    expect(callTool(tool("advanceStep"), { handle: "sc", to: -1 })).toEqual({
      kind: "dispatch",
      call: { method: "advanceStep", params: { handle: "sc", to: -1 } },
    });
  });

  test("advanceStep refuses a step below -1 at the runtime checkpoint (no move emitted)", () => {
    expect(() => callTool(tool("advanceStep"), { handle: "sc", to: -2 })).toThrow();
  });

  // The editor prefab (audit P1-4): the mount tool surfaces it as one of the interactive prefabs. The
  // mount tool keeps the prefab props untyped on the wire (the renderer's registry validates them), so
  // an editor mount round-trips its props through callTool verbatim — proving the agent CAN reach the
  // editor (the gap P1-4 closed: the mount description never named it before).
  test("mount carries an editor prefab (all three shapes) through to its Dispatch move", () => {
    for (const shape of ["fix_this", "predict_output", "fill_in_blank"]) {
      const props = {
        item: "i1",
        activity: "a",
        context: "lesson",
        hints: HINTS,
        prompt: "fix the off-by-one",
        shape,
        source: "for (let i=0;i<=n;i++){}",
        language: "js",
      };
      const move = callTool(tool("mount"), {
        handle: "ed",
        artifact: { kind: "prefab", name: "editor", props },
        placement: "flow",
        concept: "c1",
      });
      expect(move.kind).toBe("dispatch");
      if (move.kind !== "dispatch") throw new Error("expected dispatch move");
      expect(move.call.method).toBe("mount");
      // The prefab props are an untyped wire record — the agent passes them through verbatim, so the
      // editor (and its shape) reach the daemon, where the renderer's registry validates EditorProps.
      expect(move.call.params).toMatchObject({
        handle: "ed",
        artifact: { kind: "prefab", name: "editor", props: { shape, item: "i1" } },
        concept: "c1",
      });
    }
  });

  // The OpenAI-compat guard, extended explicitly to the new tools (the typebox.test.ts loop already
  // covers every tool, but pin the new ones so a future Zod-tuple in the Manifest can't slip past).
  function hasArrayItems(node: unknown): boolean {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray((node as { items?: unknown }).items)) return true;
    return Object.values(node as Record<string, unknown>).some(hasArrayItems);
  }
  for (const method of [
    "searchComponents",
    "getComponent",
    "generateComponent",
    "patch",
    "advanceStep",
    "syllabusState",
    "scaffold",
  ]) {
    test(`${method} schema is provider-portable (no positional-tuple items array)`, () => {
      expect(hasArrayItems(zodToTypebox(tool(method).params))).toBe(false);
    });
  }

  // S2 keep-teaching read: syllabusState lets the agent recover its plan + position each turn so a
  // topic-sized curriculum survives a context fold (no re-bootstrap). The tool is a thin shim over the
  // daemon read; the client fills nothing (the route resolves the session's Track from `track`).
  test("syllabusState maps the handle to its Dispatch move", () => {
    expect(callTool(tool("syllabusState"), { track: "track:rust" })).toEqual({
      kind: "dispatch",
      call: { method: "syllabusState", params: { track: "track:rust" } },
    });
  });

  test("syllabusState refuses an empty handle (TrackHandle is min(1))", () => {
    expect(() => callTool(tool("syllabusState"), { track: "" })).toThrow();
  });

  // S2 fade read: scaffold reads the server-side scaffolding level (full-worked|faded|bare) from FSRS
  // mastery, so the agent authors at the named level instead of re-guessing the fade each prompt.
  test("scaffold maps the Concept to its Dispatch move", () => {
    expect(callTool(tool("scaffold"), { concept: "limits" })).toEqual({
      kind: "dispatch",
      call: { method: "scaffold", params: { concept: "limits" } },
    });
  });

  // The visual catalog (S2): the mount tool description must surface the canvas shapes with concrete
  // props so a real visual is the path of least resistance — the diagnosis was 0 chart-scenes across 26
  // logs because the affordance was prose-only. Pin that the catalog names the high-value shapes.
  test("the mount tool description surfaces the visual catalog (chart/heatmap/stepper/timeline/sequence/causal-loop/map)", () => {
    const d = tool("mount").description;
    for (const shape of [
      "chart",
      "heatmap",
      "diagram",
      "execution-stepper",
      "timeline",
      "sequence-diagram",
      "causal-loop",
      "animation-transport",
      "overview-map",
    ]) {
      expect(d).toContain(shape);
    }
  });

  // Canvas-request compliance (live dogfood 2026-07-05, owner: "MAKE IT SPIN?"): the agent complied
  // with "animate the pendulum" but then focus-mounted a worked example in the same turn, folding the
  // animation away. The placement guidance must carry the comply-first rule — the requested visual is
  // the LAST mount of that turn — so the description edit that buried it can't silently regress.
  test("the mount tool description carries the comply-first rule for explicit visual requests", () => {
    const d = tool("mount").description;
    expect(d).toContain("COMPLY-FIRST");
    expect(d).toContain("the LAST mount of your turn");
  });
});

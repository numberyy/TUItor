import { describe, expect, test } from "bun:test";
import { type Script, ScriptedAgent } from "@tuitor/agent";
import { Dispatch, openDb } from "@tuitor/daemon";
import type { CanvasOp, Digest, DispatchRequest, DispatchResponse, Manifest } from "@tuitor/schemas";
import { PROTOCOL_VERSION } from "@tuitor/schemas";

// Zero-token behavior evals for the two live-dogfood T3 steers (see the generateComponent /
// mount routes in packages/daemon/src/dispatch.ts):
//
//  1. Duplicate-name refusal steers with the LIBRARY's answer: a second generateComponent of the
//     same name@version is Refused with a reason that names the next FREE version and says the
//     stored one mounts directly by name@version (the daemon attaches its stored source) — the
//     regression this guards is an agent blindly probing 1.0.1→1.0.4 one refused call at a time.
//  2. Name-only generated_component mount: the real agent mounts by {name, version} only
//     (generateComponent never returns source), so the daemon must attach the STORED
//     source+manifest to the delivered canvas op; a never-generated name is Refused with the
//     generate-first steer, never silently floored.
//
// Zero-token by CONSTRUCTION, like smoke.test.ts: a ScriptedAgent drives a real in-process
// Dispatch (the same seam the socket clients call through) — no model, no socket, no network.
// The daemon unit tests (component-trust/-generate) cover these routes call-by-call; this eval
// covers the AGENT-SHAPED flow end-to-end: a learner message wakes the scripted tutor, whose
// moves travel the agent caller path, and the assertions read the refusal WORDING the live agent
// would see plus the canvas op the renderer would receive.

const S = { session: "eval-gc-s1", track: "eval-gc-trk" } as const;

// A source that passes the static accident scan (only allowlisted imports).
const SRC = 'import { BoxRenderable } from "@opentui/core";\nexport const component = () => {};';

function manifestFor(version: string): Manifest {
  return {
    manifestVersion: 1,
    name: "sort-viz",
    version,
    description: "a bar-chart sorting visualizer",
    propsSchema: { type: "object", properties: {}, required: [] },
    events: [],
    capabilities: ["none"],
    provenance: { sessionId: S.session, tainted: false },
  };
}

type Move = { kind: "dispatch"; call: { method: string; params: Record<string, unknown> } };
const dispatch = (method: string, params: Record<string, unknown>): Move => ({
  kind: "dispatch",
  call: { method, params },
});

// The tutor's scripted moves for one wake: generate, generate AGAIN (the duplicate — Refused with
// the steer), mount the stored one by name@version ONLY (no source field — the agent's real
// shape), then mount a never-generated name (Refused with the generate-first steer).
const TUTOR: Script = [
  {
    match: { reason: "learner_message", summaryIncludes: ["visualizer"] },
    moves: [
      dispatch("generateComponent", { source: SRC, manifest: manifestFor("1.0.0") }),
      dispatch("generateComponent", { source: SRC, manifest: manifestFor("1.0.0") }),
      dispatch("mount", {
        handle: "viz",
        artifact: { kind: "generated_component", name: "sort-viz", version: "1.0.0" },
        placement: "flow",
      }),
      dispatch("mount", {
        handle: "ghost",
        artifact: { kind: "generated_component", name: "ghost", version: "9.9.9" },
        placement: "flow",
      }),
    ],
  },
];

function req(
  method: string,
  params: unknown,
  nowMs: number,
  callId: string,
  caller: DispatchRequest["caller"],
): DispatchRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller,
    method,
    params,
    context: { nowMs, session: S.session },
  };
}

// Run the scripted tutor through a real in-process Dispatch (the harness.ts pattern, trimmed to
// the component flow): the renderer opens Track+Session (a Trusted session — openSession opens
// restricted:false), a learner message wakes the tutor, and every tutor move travels the agent
// caller path. Returns the agent-call responses IN ORDER plus every delivered canvas op.
function runComponentEval() {
  const d = new Dispatch(openDb(":memory:"));
  const agent = new ScriptedAgent(TUTOR);
  let t = 1_000_000;
  const next = () => (t += 1000);
  let rn = 0;
  let an = 0;

  const ops: CanvasOp[] = [];
  d.subscribeCanvas(S.session, (op) => ops.push(op));
  const pushed: Digest[] = [];
  d.subscribe(S.session, (digest) => pushed.push(digest));

  const renderer = (method: string, params: unknown) =>
    d.handle(req(method, params, next(), `${S.session}-r${rn++}`, "renderer"));

  renderer("openTrack", { id: S.track, topic: "Rust", session: S.session });
  renderer("openSession", { id: S.session, track: S.track });

  pushed.length = 0;
  renderer("emitEvent", {
    event: { kind: "learner_message", atMs: next(), text: "build me a sorting visualizer" },
  });
  const digest = pushed[pushed.length - 1];
  if (!digest) throw new Error("the learner message pushed no Digest — the wake never happened");

  const agentCalls: { method: string; response: DispatchResponse }[] = [];
  for (const move of agent.receive(digest)) {
    if (move.kind !== "dispatch") continue;
    const params =
      "session" in move.call.params ? { ...move.call.params, session: S.session } : move.call.params;
    agentCalls.push({
      method: move.call.method,
      response: d.handle(req(move.call.method, params, next(), `${S.session}-a${an++}`, "agent")),
    });
  }
  return { agentCalls, ops, remaining: agent.remaining() };
}

function okValue(r: DispatchResponse): unknown {
  if (r.result.outcome !== "ok") {
    throw new Error(`expected ok, got ${r.result.outcome}: ${JSON.stringify(r.result)}`);
  }
  return r.result.value;
}

function refusal(r: DispatchResponse) {
  if (r.result.outcome !== "refusal") {
    throw new Error(`expected refusal, got ${r.result.outcome}: ${JSON.stringify(r.result)}`);
  }
  return r.result.refusal;
}

describe("component steers — scripted agent, end-to-end through Dispatch (zero-token)", () => {
  test("duplicate generateComponent is Refused naming the next FREE version and the mount-the-stored-one move", () => {
    const { agentCalls } = runComponentEval();
    // The first generation stores at the quarantined rung (only a human climbs the ladder).
    const stored = okValue(agentCalls[0]!.response) as { id: string; rung: string };
    expect(stored.id).toBe("sort-viz@1.0.0");
    expect(stored.rung).toBe("quarantined");
    // The second generation of the SAME name@version is Refused with the library's answer: every
    // stored version named, the next free one computed (never a blind-probe treadmill), and the
    // cheaper move stated first — the stored component mounts by name@version, source attached.
    const dup = refusal(agentCalls[1]!.response);
    expect(dup.refused).toBe("generateComponent");
    expect(dup.reason).toContain("component sort-viz@1.0.0 already exists");
    expect(dup.reason).toContain('stored versions of "sort-viz": 1.0.0');
    expect(dup.reason).toContain(
      "mount it directly by name@version and the daemon attaches its stored source",
    );
    expect(dup.reason).toContain("use version 1.0.1 (the next free one)");
    expect(dup.reason).toContain("never clobbers a reviewed row");
    // The permitted alternatives carry both moves as callable steers: the no-source mount and the
    // re-author under the exact next free version.
    const mountAlt = dup.permitted.find((p) => p.method === "mount");
    expect(mountAlt?.description).toContain("no source field needed");
    const regenAlt = dup.permitted.find((p) => p.method === "generateComponent");
    expect(regenAlt?.description).toContain("1.0.1");
  });

  test("a name-only mount delivers the STORED source on the canvas op; a never-generated name gets the generate-first steer", () => {
    const { agentCalls, ops, remaining } = runComponentEval();
    // The name-only mount (exactly the shape the duplicate refusal steered to) succeeds…
    okValue(agentCalls[2]!.response);
    // …and the DELIVERED op carries the stored source + manifest (the attach) — without it the
    // renderer floors the component (livedriver's source+manifest requirement).
    const mount = ops.find(
      (o) => o.type === "mount" && o.artifact.kind === "generated_component",
    );
    expect(mount).toBeDefined();
    if (mount?.type !== "mount" || mount.artifact.kind !== "generated_component") {
      throw new Error("expected a generated_component mount op");
    }
    expect(mount.artifact.name).toBe("sort-viz");
    expect(mount.artifact.source).toBe(SRC);
    expect(mount.artifact.manifest).toBeDefined();
    // Mounting a name the library never stored is Refused with the honest generate-first steer,
    // never silently floored.
    const ghost = refusal(agentCalls[3]!.response);
    expect(ghost.refused).toBe("mount");
    expect(ghost.reason).toContain("no component ghost@9.9.9 in the library");
    expect(ghost.reason).toContain(
      "generate it (searchComponents, then generateComponent) before mounting",
    );
    // And no canvas op ever delivered the ghost.
    expect(ops.some((o) => o.type === "mount" && o.handle === "ghost")).toBe(false);
    // The script was fully consumed (the wake really drove every move).
    expect(remaining).toBe(0);
  });
});

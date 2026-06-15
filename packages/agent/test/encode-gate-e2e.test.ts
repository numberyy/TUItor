import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import {
  type DispatchRequest,
  type DispatchResponse,
  PROTOCOL_VERSION,
  type Scene,
} from "@tuitor/schemas";
import { callTool, TUTORING_TOOLS } from "../src/index";

// End-to-end encode-before-test gate over the REAL agent path: callTool (where the mount tool's
// Zod params would strip unknown keys) → the emitted DispatchMove → a real Dispatch.handle. The
// daemon-side gate suite drives `call("mount", {...concept, coupledPretest})` directly against the
// route, bypassing the agent seam where the strip happens; this proves the fields survive the seam
// and actually reach (and clear) the gate. Without the tools.ts fix, every assertion here fails:
// `concept` never arrives so the Concept-scoped gate falls back to props.item, and `coupledPretest`
// never arrives so the bypass is unreachable from the live agent.

const mountTool = TUTORING_TOOLS.find((t) => t.method === "mount");
if (!mountTool) throw new Error("mount tool missing");
const MOUNT = mountTool;

const SCENE: Scene = {
  version: 1,
  root: { type: "text", id: "t", spans: [{ text: "binary search checks the middle" }] },
  steps: [],
};
// A schema-valid quiz props record. The daemon validates a prefab's props at mount (mount-props
// validation) BEFORE the encode-before-test gate, so an invalid `{item}` would Refuse on props and
// never reach the gate — these tests must trip the GATE, and the post-encoding/coupled-pretest mounts
// must clear the props check to reach `ok`, so the quiz carries real props.
const quiz = (item: string) => ({
  kind: "prefab" as const,
  name: "quiz",
  props: {
    item,
    activity: "a",
    prompt: "Where does the next midpoint land?",
    context: "lesson" as const,
    hints: [
      { level: 1, text: "h1" },
      { level: 2, text: "h2" },
      { level: 3, text: "h3" },
    ],
    mode: { format: "mcq" as const, options: ["a", "b"], answerIndex: 0 },
  },
});

// Drive the mount the way the live agent client does: callTool builds the move, then the client
// fills the session into params + context before handing it to the daemon (client.ts emitMove).
function makeReq(args: unknown, nowMs: number, callId: string, session: string): DispatchRequest {
  const move = callTool(MOUNT, args);
  if (move.kind !== "dispatch") throw new Error("expected dispatch move");
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller: "agent",
    method: move.call.method,
    params: { ...move.call.params, session },
    context: { nowMs, session },
  };
}

function seed() {
  const d = new Dispatch(openDb(":memory:"));
  const S = "ebt-e2e";
  let t = 1000;
  const raw = (m: string, p: unknown): DispatchResponse =>
    d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: `c${t++}`,
      caller: "agent",
      method: m,
      params: p,
      context: { nowMs: t, session: S },
    });
  raw("openTrack", { id: "trk", topic: "BinarySearch", session: S });
  raw("openSession", { id: S, track: "trk" });
  raw("upsertConcept", { id: "c1", label: "Binary search", track: "trk", prereqs: [], session: S });
  raw("openActivity", { id: "a", session: S, kind: "quiz" });
  raw("propose", {
    proposal: {
      id: "i1",
      graderType: "deterministic",
      prompt: "Where does the next midpoint land?",
      body: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
      hints: [
        { level: 1, text: "h1" },
        { level: 2, text: "h2" },
        { level: 3, text: "h3" },
      ],
      artifactRef: { artifact: "prefab", name: "quiz", props: {} },
      conceptLinks: ["c1"],
      activityId: "a",
    },
    session: S,
  });
  const mount = (args: Record<string, unknown>) =>
    d.handle(makeReq({ placement: "flow", ...args }, t, `m${t++}`, S));
  return { mount };
}

describe("encode-before-test gate — live agent path (callTool → emit → daemon)", () => {
  test("scene-first then quiz clears the gate (concept rides through the tool seam)", () => {
    const { mount } = seed();
    const scene = mount({ handle: "sc", artifact: { kind: "scene", scene: SCENE }, concept: "c1" });
    expect(scene.result.outcome).toBe("ok");
    const q = mount({ handle: "q", artifact: quiz("i1"), concept: "c1" });
    expect(q.result.outcome).toBe("ok");
  });

  test("a coupled-pretest declared via the tool bypasses the gate without prior encoding", () => {
    const { mount } = seed();
    const q = mount({ handle: "q", artifact: quiz("i1"), concept: "c1", coupledPretest: true });
    expect(q.result.outcome).toBe("ok");
  });

  test("a cold standalone quiz is still refused through the live path", () => {
    const { mount } = seed();
    const q = mount({ handle: "q", artifact: quiz("i1"), concept: "c1" });
    expect(q.result.outcome).toBe("refusal");
  });
});

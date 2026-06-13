import {
  type ArtifactRef,
  type DispatchContext,
  type DispatchRequest,
  type ItemBody,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import type { Dispatch } from "../src/index";

// Shared fixtures/builders for the Dispatch + Journal + replay tests. A small, readable,
// deterministic vocabulary — no opaque blobs. The recorded-session fixture under
// test/fixtures/ is produced by `recordSampleSession` here (the regeneration script lives
// in scripts/gen-fixture.ts), never hand-edited.

export const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];
export const MCQ: ItemBody = { format: "mcq", options: ["a", "b"], answerIndex: 0 };
export const REF: ArtifactRef = { artifact: "prefab", name: "quiz", props: {} };

// A request builder with a fixed injected clock and calling session: no ambient time, ever.
// Each call carries its own callId so journal partitioning and verification have stable keys.
export function req(
  method: string,
  params: unknown,
  nowMs: number,
  callId: string,
  session?: string,
  caller: DispatchRequest["caller"] = "agent",
): DispatchRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller,
    method,
    params,
    context: { nowMs, session } satisfies DispatchContext,
  };
}

// Drive one small, self-contained, clean (untainted) session entirely through Dispatch,
// in call order, advancing the injected clock deterministically. Every record read is one
// this session itself wrote, so verification replay over a fresh empty DB is byte-stable.
export function recordSampleSession(d: Dispatch, session = "fix-sess"): void {
  let t = 1_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (method: string, params: unknown) =>
    d.handle(req(method, params, next(), `${session}-${n++}`, session));

  call("openTrack", { id: "fix-trk", topic: "Rust", session });
  call("openSession", { id: session, track: "fix-trk" });
  call("upsertConcept", {
    id: "fix-c1",
    label: "Borrowing",
    track: "fix-trk",
    prereqs: [],
    session,
  });
  call("openActivity", { id: "fix-a1", session, kind: "quiz" });
  call("propose", {
    proposal: {
      id: "fix-i1",
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["fix-c1"],
      activityId: "fix-a1",
    },
    session,
  });
  // Reveal before any attempt: a documented Refusal path, captured in the fixture.
  call("record", {
    signal: { kind: "revealed", item: "fix-i1", learnerInitiated: true },
    session,
  });
  call("mayReveal", { item: "fix-i1" });
  call("ratify", { item: "fix-i1", verdict: "kept" });
  call("schedule", { item: "fix-i1" });
  call("record", {
    signal: {
      kind: "attempted",
      item: "fix-i1",
      activity: "fix-a1",
      response: "a",
      outcome: { adapter: "deterministic", correct: true },
      hintsUsed: 0,
      context: "lesson",
    },
    session,
  });
  call("record", {
    signal: { kind: "revealed", item: "fix-i1", learnerInitiated: true },
    session,
  });
  call("mastery", { concept: "fix-c1" });
  call("closeSession", { session });
}

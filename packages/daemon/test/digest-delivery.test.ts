import { describe, expect, test } from "bun:test";
import type { Digest, Event } from "@tuitor/schemas";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";

// The Digest-delivery seam Dispatch grew for the agent (doc 6 §4; ADR-0017): emitEvent feeds a
// session's EventDigest and pushes any produced Digest to the subscribed sink, queuing wakes
// while no subscriber is attached so a late- or re-attaching agent never misses one. No ambient
// clock — every event carries its own atMs through the injected context.

function emit(d: Dispatch, session: string, event: Event, nowMs = event.atMs) {
  return d.handle({
    protocolVersion: PROTOCOL_VERSION,
    callId: `e-${event.atMs}`,
    caller: "renderer",
    method: "emitEvent",
    params: { event },
    context: { nowMs, session },
  });
}

const learner = (atMs: number, text: string): Event => ({ kind: "learner_message", atMs, text });

describe("Dispatch Digest delivery", () => {
  test("a subscribed sink receives the wake a learner message produces", () => {
    const d = new Dispatch(openDb(":memory:"));
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    emit(d, "s", learner(1000, "hi"));
    expect(got).toHaveLength(1);
    expect(got[0]?.reason).toBe("learner_message");
    expect(got[0]?.session).toBe("s");
  });

  test("a wake produced with no subscriber is queued and flushed on subscribe (in order)", () => {
    const d = new Dispatch(openDb(":memory:"));
    // Two learner messages before anyone subscribes — both must survive, in order.
    emit(d, "s", learner(1000, "first"));
    emit(d, "s", learner(2000, "second"));
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    expect(got.map((g) => g.summaries[0])).toEqual(["learner: first", "learner: second"]);
  });

  test("unsubscribe stops delivery; a wake then queues for the next subscriber", () => {
    const d = new Dispatch(openDb(":memory:"));
    const first: Digest[] = [];
    const unsub = d.subscribe("s", (dg) => first.push(dg));
    emit(d, "s", learner(1000, "a"));
    expect(first).toHaveLength(1);
    unsub();
    // No subscriber now: this wake queues rather than dropping.
    emit(d, "s", learner(2000, "b"));
    expect(first).toHaveLength(1);
    const second: Digest[] = [];
    d.subscribe("s", (dg) => second.push(dg));
    expect(second.map((g) => g.summaries[0])).toEqual(["learner: b"]);
  });

  test("a re-subscribe replaces the sink (warm-resume after respawn) without leaking the old", () => {
    const d = new Dispatch(openDb(":memory:"));
    const stale: Digest[] = [];
    d.subscribe("s", (dg) => stale.push(dg));
    const fresh: Digest[] = [];
    d.subscribe("s", (dg) => fresh.push(dg));
    emit(d, "s", learner(1000, "x"));
    // Only the current sink is fed; the replaced one is silent.
    expect(stale).toHaveLength(0);
    expect(fresh).toHaveLength(1);
  });

  test("sessions are isolated: one session's wake never reaches another's sink", () => {
    const d = new Dispatch(openDb(":memory:"));
    const a: Digest[] = [];
    const b: Digest[] = [];
    d.subscribe("sa", (dg) => a.push(dg));
    d.subscribe("sb", (dg) => b.push(dg));
    emit(d, "sa", learner(1000, "for-a"));
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
  });

  test("mechanical events coalesce into one burst wake at the window edge", () => {
    const d = new Dispatch(openDb(":memory:"));
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // Two quiz answers within the 5s window, then a third a full window later closes the burst.
    emit(d, "s", { kind: "quiz_answered", atMs: 1000, item: "i1", correct: true });
    emit(d, "s", { kind: "quiz_answered", atMs: 2000, item: "i2", correct: false });
    expect(got).toHaveLength(0); // still buffering
    emit(d, "s", { kind: "quiz_answered", atMs: 7000, item: "i3", correct: true });
    // The first two coalesced into one burst when the third landed at the window edge.
    expect(got).toHaveLength(1);
    expect(got[0]?.reason).toBe("mechanical_burst");
    expect(got[0]?.summaries).toHaveLength(2);
  });

  test("learnTrack posture (G1) rides ONLY the opening Digest the agent reads", () => {
    const d = new Dispatch(openDb(":memory:"));
    // The CLI's `ask` path: learnTrack stamps posture before any event creates the digester.
    d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "lt",
      caller: "renderer",
      method: "learnTrack",
      params: { track: "track:t", topic: "t", session: "s", posture: "answer" },
      context: { nowMs: 0, session: "s" },
    });
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // The opening learner_message wake carries the posture…
    emit(d, "s", learner(1000, "big-O of binary search"));
    expect(got[0]?.posture).toBe("answer");
    // …and a later wake omits it (the agent inherits the posture it already read).
    emit(d, "s", learner(2000, "follow-up"));
    expect(got[1]?.posture).toBeUndefined();
  });

  test("learnTrack with no posture leaves the opening Digest postureless (the teach default)", () => {
    const d = new Dispatch(openDb(":memory:"));
    d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "lt",
      caller: "renderer",
      method: "learnTrack",
      params: { track: "track:t", topic: "t", session: "s" },
      context: { nowMs: 0, session: "s" },
    });
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    emit(d, "s", learner(1000, "hi"));
    expect(got[0]?.posture).toBeUndefined();
  });

  test("an emitEvent with no session in the context is a structured Refusal, not a crash", () => {
    const d = new Dispatch(openDb(":memory:"));
    const res = d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "e0",
      caller: "renderer",
      method: "emitEvent",
      params: { event: learner(1000, "hi") },
      context: { nowMs: 1000 },
    });
    expect(res.result.outcome).toBe("refusal");
  });

  test("a malformed event refuses cleanly at the seam, never crashing", () => {
    const d = new Dispatch(openDb(":memory:"));
    const res = d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "e0",
      caller: "renderer",
      method: "emitEvent",
      params: { event: { kind: "not_a_kind", atMs: 1 } },
      context: { nowMs: 1, session: "s" },
    });
    expect(res.result.outcome).toBe("refusal");
  });
});

import { describe, expect, test } from "bun:test";
import type { Digest, Event } from "@tuitor/schemas";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";

// The daemon wake timer (P1-1): tickSessions drives each open session's EventDigest idle/burst-flush
// path on the injected wall clock, so an idle learner past the threshold wakes the agent and a buffered
// mechanical burst surfaces WITHOUT a later inbound event — the gap the audit named (tick() had no
// runtime caller, so idle wakes / buffered bursts / pauseProfile never fired). The time is passed in,
// never read ambiently here, so a test drives it deterministically with zero sleeps (ADR-0010).

function emit(d: Dispatch, session: string, event: Event, nowMs = event.atMs) {
  return d.handle({
    protocolVersion: PROTOCOL_VERSION,
    callId: `e-${event.atMs}-${Math.random()}`,
    caller: "renderer",
    method: "emitEvent",
    params: { event },
    context: { nowMs, session },
  });
}

const IDLE = 90_000; // WAKE_POLICY.idleThresholdMs
const W = 5_000; // WAKE_POLICY.coalesceWindowMs

describe("Dispatch tickSessions — timer-driven idle wakes and burst flushes", () => {
  test("a session idle past the threshold wakes the agent on a tick", () => {
    const d = new Dispatch(openDb(":memory:"));
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // One event opens the session's idle clock at t=1000.
    emit(d, "s", { kind: "learner_message", atMs: 1000, text: "hi" });
    got.length = 0; // drop the immediate learner wake; we care about the idle tick

    // A tick one millisecond before the threshold does NOT wake.
    d.tickSessions(1000 + IDLE - 1);
    expect(got).toHaveLength(0);

    // A tick at the threshold wakes with an idle Digest.
    d.tickSessions(1000 + IDLE);
    expect(got).toHaveLength(1);
    expect(got[0]?.reason).toBe("idle");
    expect(got[0]?.idleMs).toBe(IDLE);

    // One idle wake per quiet stretch: a further tick (no new events) does not re-wake at once.
    d.tickSessions(1000 + IDLE + 1);
    expect(got).toHaveLength(1);
  });

  test("a frantic-retry burst surfaces as recentBurst on a tick, with NO later inbound event", () => {
    const d = new Dispatch(openDb(":memory:"));
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // Two wrong quiz answers on the SAME item, rapid-fire, inside the coalesce window — frantic resubmits.
    emit(d, "s", { kind: "quiz_answered", atMs: 1000, item: "i1", correct: false });
    emit(d, "s", { kind: "quiz_answered", atMs: 1500, item: "i1", correct: false });
    // Still buffering — the old bug: this burst sat forever because nothing flushed it without a
    // later inbound event.
    expect(got).toHaveLength(0);

    // A tick a full window past the burst opening flushes it — no new event needed.
    d.tickSessions(1000 + W);
    expect(got).toHaveLength(1);
    expect(got[0]?.reason).toBe("mechanical_burst");
    // The stream-shaped recentBurst rode the flushed burst (two wrong resubmits on i1).
    expect(got[0]?.struggle?.recentBurst).toEqual({ item: "i1", wrongResubmits: 2 });
  });

  test("a tick before the burst window edge does not flush (still coalescing)", () => {
    const d = new Dispatch(openDb(":memory:"));
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    emit(d, "s", { kind: "quiz_answered", atMs: 1000, item: "i1", correct: false });
    d.tickSessions(1000 + W - 1); // one before the edge
    expect(got).toHaveLength(0);
  });

  test("a tick with no subscriber queues the wake; it flushes on subscribe", () => {
    const d = new Dispatch(openDb(":memory:"));
    // Open the idle clock with an event, no subscriber attached.
    emit(d, "s", { kind: "learner_message", atMs: 1000, text: "hi" });
    d.tickSessions(1000 + IDLE); // produces an idle wake while nobody is listening
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // The queued idle wake is delivered on attach (the learner-message wake also queued ahead of it).
    expect(got.some((g) => g.reason === "idle")).toBe(true);
  });

  test("queued idle wakes coalesce: an abandoned session delivers ONE idle wake on warm resume, not a storm", () => {
    // An abandoned-but-open session (agent reaped, NO closeSession — warm-resume design) ticks an idle
    // Digest every idleThreshold forever with no subscriber. Unbounded queuing would, on warm resume,
    // flush hundreds and run one model call PER Digest (a token-spend storm). Idle wakes coalesce so at
    // most ONE is held; the warm-resume agent gets a single "you were idle" wake.
    const d = new Dispatch(openDb(":memory:"));
    emit(d, "s", { kind: "learner_message", atMs: 1000, text: "hi" });
    // Many idle ticks with nobody listening (the session sat abandoned for a long time).
    for (let i = 1; i <= 20; i++) d.tickSessions(1000 + IDLE * i);
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // The learner-message wake queued ahead, then exactly ONE idle wake — not twenty.
    expect(got.filter((g) => g.reason === "idle")).toHaveLength(1);
  });

  test("coalescing keeps mechanical bursts in full — only idle wakes collapse", () => {
    // Mechanical bursts are real pedagogy state (frantic resubmits), not a runaway clock — they must
    // NOT be coalesced away. Two separate burst windows with no subscriber both survive in the queue.
    const d = new Dispatch(openDb(":memory:"));
    emit(d, "s", { kind: "quiz_answered", atMs: 1000, item: "i1", correct: false });
    d.tickSessions(1000 + W); // flush burst 1 (queued)
    emit(d, "s", { kind: "quiz_answered", atMs: 20000, item: "i2", correct: false });
    d.tickSessions(20000 + W); // flush burst 2 (queued)
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    expect(got.filter((g) => g.reason === "mechanical_burst")).toHaveLength(2);
  });

  test("a closed session is not ticked (its digester was dropped)", () => {
    const d = new Dispatch(openDb(":memory:"));
    // openTrack/openSession so the session exists, then drive it open and closed through Dispatch.
    let t = 1000;
    const next = () => (t += 1000);
    const call = (method: string, params: unknown) =>
      d.handle({
        protocolVersion: PROTOCOL_VERSION,
        callId: `c-${t}`,
        caller: "agent",
        method,
        params,
        context: { nowMs: next(), session: "s" },
      });
    call("openTrack", { id: "trk", topic: "Rust", session: "s" });
    call("openSession", { id: "s", track: "trk" });
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    emit(d, "s", { kind: "learner_message", atMs: 2000, text: "hi" });
    got.length = 0;
    call("closeSession", { session: "s" });
    // After close the digester is gone, so a tick produces nothing for it.
    d.tickSessions(2000 + IDLE);
    expect(got).toHaveLength(0);
  });
});

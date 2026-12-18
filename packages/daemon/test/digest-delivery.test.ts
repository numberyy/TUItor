import { describe, expect, test } from "bun:test";
import type { Digest } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { freeQuestion, PLAN, req } from "./helpers";

// The Digest-delivery seam Dispatch keeps for the agent (ADR-0017): a learner's answer wakes the
// session's agent with their words, and a wake made while no agent is subscribed is queued so a
// late- or re-attaching agent never misses one. No ambient clock: every call carries its own nowMs.

// A Dispatch with `ask` sittings open (every answer only wakes the tutor) on one Track.
function mk(...sessions: string[]) {
  const d = new Dispatch(openDb(":memory:"));
  let t = 1_000;
  const call = (method: string, params: unknown, session?: string) => {
    t += 10;
    return d.handle(req(method, params, t, `c${t}`, session, "renderer"));
  };
  for (const s of sessions) {
    call("learnTrack", { track: "t", topic: "Rust", session: s, posture: "answer" }, s);
  }
  const say = (session: string, text: string) => call("answer", { kind: "text", text }, session);
  return { d, call, say };
}

const texts = (got: Digest[]) => got.map((g) => g.text);

describe("Dispatch Digest delivery", () => {
  test("a subscribed sink receives the learner's words", () => {
    const { d, say } = mk("s");
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    say("s", "hi");
    expect(got).toEqual([{ version: 2, session: "s", text: "hi" }]);
  });

  test("a wake produced with no subscriber is queued and flushed on subscribe (in order)", () => {
    const { d, say } = mk("s");
    say("s", "first");
    say("s", "second");
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    expect(texts(got)).toEqual(["first", "second"]);
  });

  test("unsubscribe stops delivery; a wake then queues for the next subscriber", () => {
    const { d, say } = mk("s");
    const first: Digest[] = [];
    const unsub = d.subscribe("s", (dg) => first.push(dg));
    say("s", "a");
    unsub();
    say("s", "b");
    expect(texts(first)).toEqual(["a"]);
    const second: Digest[] = [];
    d.subscribe("s", (dg) => second.push(dg));
    expect(texts(second)).toEqual(["b"]);
  });

  test("a re-subscribe replaces the sink (a respawned agent) without leaking the old", () => {
    const { d, say } = mk("s");
    const stale: Digest[] = [];
    d.subscribe("s", (dg) => stale.push(dg));
    const fresh: Digest[] = [];
    d.subscribe("s", (dg) => fresh.push(dg));
    say("s", "x");
    expect(stale).toHaveLength(0);
    expect(fresh).toHaveLength(1);
  });

  test("sessions are isolated: one session's wake never reaches another's sink", () => {
    const { d, say } = mk("sa", "sb");
    const a: Digest[] = [];
    const b: Digest[] = [];
    d.subscribe("sa", (dg) => a.push(dg));
    d.subscribe("sb", (dg) => b.push(dg));
    say("sa", "for-a");
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
  });

  test("a lesson reply wakes the tutor with the code or 'just tell me' when it is not text", () => {
    const { d, call } = mk();
    call("learnTrack", { track: "l", topic: "Search", session: "s", posture: "teach" }, "s");
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    d.handle(
      req(
        "tutorTurn",
        { turn: 1, plan: PLAN, question: freeQuestion("halving") },
        5_000,
        "t1",
        "s",
      ),
    );
    call("answer", { kind: "tellMe" }, "s");
    expect(texts(got)).toEqual(["just tell me"]);
  });

  test("a refused answer wakes nothing", () => {
    const { d, call } = mk();
    call("learnTrack", { track: "l", topic: "Search", session: "s", posture: "teach" }, "s");
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    d.handle(
      req(
        "tutorTurn",
        { turn: 1, plan: PLAN, question: freeQuestion("halving") },
        5_000,
        "t1",
        "s",
      ),
    );
    const res = call("answer", { kind: "code", code: "x" }, "s");
    expect(res.result.outcome).toBe("refusal");
    expect(got).toHaveLength(0);
  });

  test("an answer with no session, or malformed, is a structured Refusal, not a crash", () => {
    const { call } = mk("s");
    expect(call("answer", { kind: "text", text: "hi" }).result.outcome).toBe("refusal");
    expect(call("answer", { kind: "not_a_kind" }, "s").result.outcome).toBe("refusal");
  });
});

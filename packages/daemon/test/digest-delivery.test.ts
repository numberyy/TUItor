import { describe, expect, test } from "bun:test";
import type { Digest } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { req } from "./helpers";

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
  test("a wake produced with no subscriber is queued and flushed on subscribe (in order)", () => {
    const { d, say } = mk("s");
    say("s", "first");
    say("s", "second");
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    expect(texts(got)).toEqual(["first", "second"]);
  });
});

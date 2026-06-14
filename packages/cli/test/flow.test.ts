import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import {
  DEFAULT_WARM_WINDOW_MS,
  type Digest,
  type DispatchRequest,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { type Caller, describeResume, type FlowDeps, learn, resume, slugTrack } from "../src/flow";

// The learn/resume orchestration, driven over an in-process Dispatch exactly as it runs over the
// socket — no daemon process, no terminal, no tokens. The Caller seam is the only difference
// between this and production: here it wraps a Dispatch directly. The clock and id minters are
// injected, so every assertion is deterministic; the warm/cold decision is the daemon's (tested
// in the daemon suite), here we assert the CLI threads it correctly and acts on the plan.

const WARM = DEFAULT_WARM_WINDOW_MS;

// An in-process Caller: assemble the renderer-role envelope around the flow's call, injecting the
// session into params for routes that declare it (the same split the socket caller makes).
function inProcessCaller(d: Dispatch, session: string): Caller {
  let n = 0;
  return {
    async send(method, params, nowMs) {
      const withSession = "session" in params ? { ...params, session } : params;
      const request: DispatchRequest = {
        protocolVersion: PROTOCOL_VERSION,
        callId: `${session}-c${n++}`,
        caller: "renderer",
        method,
        params: withSession,
        context: { nowMs, session },
      };
      return d.handle(request);
    },
  };
}

// A deterministic FlowDeps with a controllable clock and a fixed session id.
function deps(session: string, clock: () => number): FlowDeps {
  return { clock, trackId: slugTrack, sessionId: () => session };
}

describe("slugTrack", () => {
  test("the same topic (any casing/spacing) maps to the same Track id", () => {
    expect(slugTrack("Rust Ownership")).toBe("track:rust-ownership");
    expect(slugTrack("  rust   ownership  ")).toBe("track:rust-ownership");
    expect(slugTrack("Rust Ownership")).toBe(slugTrack("rust ownership"));
  });

  test("a topic with no alphanumerics falls back to untitled, never an empty id", () => {
    expect(slugTrack("!!!")).toBe("track:untitled");
  });

  // G5: the id is the Track's stable identity — it must be the TOPIC, not the request prose around it.
  test("a request-verb framing slugs to the topic, not the imperative prose", () => {
    expect(slugTrack("teach me binary search")).toBe("track:binary-search");
    expect(slugTrack("teach me about quicksort")).toBe("track:quicksort");
    expect(slugTrack("explain how recursion works")).toBe("track:recursion-works");
    expect(slugTrack("what is a monad")).toBe("track:monad");
    // The bare topic is unchanged — the create-or-reopen contract still maps "Rust Ownership" and a
    // "teach me rust ownership" request to the same Track.
    expect(slugTrack("teach me rust ownership")).toBe(slugTrack("Rust Ownership"));
  });

  test("a run-on topic is bounded, so a sentence never becomes the id", () => {
    const slug = slugTrack(
      "the complete history of the roman empire from founding to fall and beyond",
    );
    expect(slug.slice("track:".length).split("-").length).toBeLessThanOrEqual(8);
  });
});

describe("learn create-or-reopen", () => {
  test("first learn creates the Track; a second learn of the same topic reopens it", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);

    const a = await learn(inProcessCaller(d, "sA"), "Rust", deps("sA", clock));
    expect(a.reopened).toBe(false);
    expect(a.track).toBe("track:rust");

    const b = await learn(inProcessCaller(d, "sB"), "rust", deps("sB", clock));
    expect(b.reopened).toBe(true);
    expect(b.track).toBe(a.track); // same Track, different Session
    expect(b.session).toBe("sB");
  });

  test("posture (G1) threads through learn -> learnTrack -> the opening Digest", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    // `tuitor ask` opens with posture "answer"; the daemon stamps it on the opening wake.
    await learn(
      inProcessCaller(d, "sA"),
      "big-O of binary search",
      deps("sA", clock),
      undefined,
      "answer",
    );
    const got: Digest[] = [];
    d.subscribe("sA", (dg) => got.push(dg));
    // The opening learner_message (what runAsk seeds) wakes the agent with the posture attached.
    d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "sA-msg",
      caller: "renderer",
      method: "emitEvent",
      params: { event: { kind: "learner_message", atMs: clock(), text: "big-O of binary search" } },
      context: { nowMs: t, session: "sA" },
    });
    expect(got[0]?.posture).toBe("answer");

    // `tuitor learn` opens with posture "teach"; a learn with no posture omits it (the daemon default).
    await learn(inProcessCaller(d, "sB"), "binary search", deps("sB", clock), undefined, "teach");
    const teach: Digest[] = [];
    d.subscribe("sB", (dg) => teach.push(dg));
    d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "sB-msg",
      caller: "renderer",
      method: "emitEvent",
      params: { event: { kind: "learner_message", atMs: clock(), text: "Teach me binary search" } },
      context: { nowMs: t, session: "sB" },
    });
    expect(teach[0]?.posture).toBe("teach");
  });

  test("learn runs the Syllabus propose -> ratify flow when one is supplied", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    const res = await learn(inProcessCaller(d, "s1"), "Rust", deps("s1", clock), {
      concepts: ["borrowing", "lifetimes"],
      approved: ["borrowing", "lifetimes"],
    });
    expect(res.reopened).toBe(false);
    // The ratified Syllabus is now learner memory; mastery on a fresh Concept reads unexplored,
    // proving the Concept was created and linked (a clean, non-refusing read).
    const m = d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "m",
      caller: "renderer",
      method: "mastery",
      params: { concept: "borrowing" },
      context: { nowMs: clock(), session: "s1" },
    });
    expect(m.result.outcome).toBe("ok");
  });
});

describe("resume threads the daemon's warm/cold plan", () => {
  test("within the window -> warm: the CLI describes a restore", async () => {
    const d = new Dispatch(openDb(":memory:"));
    const track = slugTrack("Rust");
    // Open a sitting at t=0 (learn), then resume within the window.
    let t = 0;
    const clock = () => t;
    await learn(inProcessCaller(d, "s1"), "Rust", {
      clock,
      trackId: slugTrack,
      sessionId: () => "s1",
    });
    t = WARM - 1;
    const plan = await resume(inProcessCaller(d, "s2"), track, deps("s2", clock));
    expect(plan.mode).toBe("warm");
    expect(describeResume(plan)).toContain("warm resume");
  });

  test("past the window -> cold: the CLI describes a recap (or a fresh start)", async () => {
    const d = new Dispatch(openDb(":memory:"));
    const track = slugTrack("Rust");
    let t = 0;
    const clock = () => t;
    await learn(inProcessCaller(d, "s1"), "Rust", {
      clock,
      trackId: slugTrack,
      sessionId: () => "s1",
    });
    t = WARM + 1;
    const plan = await resume(inProcessCaller(d, "s2"), track, deps("s2", clock));
    expect(plan.mode).toBe("cold");
    expect(describeResume(plan)).toContain("cold resume");
  });

  test("resume with no prior Session ever -> cold, starting fresh", async () => {
    const d = new Dispatch(openDb(":memory:"));
    // The Track must exist for resume to address it; create it with no Session via openTrack.
    d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "ot",
      caller: "renderer",
      method: "openTrack",
      params: { id: "track:rust", topic: "Rust", session: "boot" },
      context: { nowMs: 0, session: "boot" },
    });
    const plan = await resume(
      inProcessCaller(d, "s1"),
      "track:rust",
      deps("s1", () => 5000),
    );
    expect(plan.mode).toBe("cold");
    if (plan.mode === "cold") expect(plan.reason).toBe("no_prior_session");
    expect(describeResume(plan)).toContain("starting fresh");
  });
});

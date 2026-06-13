import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import { DEFAULT_WARM_WINDOW_MS, type DispatchRequest, PROTOCOL_VERSION } from "@tuitor/schemas";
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

import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import {
  DEFAULT_WARM_WINDOW_MS,
  type Digest,
  type DispatchRequest,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import {
  askClosingLine,
  type Caller,
  describeResume,
  type FlowDeps,
  learn,
  nearDuplicateTrack,
  normalizeTopic,
  resume,
  settleAsk,
  slugTrack,
  titleTrack,
} from "../src/flow";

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

  // Track hygiene (live dogfood): visual verbs and tier directives are request framing, not topic —
  // "ANIMATE A SPINNING BEYBLADE, T3 STYLE" and "spinning beyblade" must be the SAME Track.
  test("visual request verbs and a trailing tier directive strip to the same identity", () => {
    expect(slugTrack("ANIMATE A SPINNING BEYBLADE, T3 STYLE")).toBe(slugTrack("spinning beyblade"));
    expect(slugTrack("draw the tcp handshake in t2")).toBe(slugTrack("tcp handshake"));
  });
});

describe("titleTrack derives a clean display title, mechanically", () => {
  test("a shouted raw prompt with request framing becomes a clean topic-cased title", () => {
    expect(titleTrack("ANIMATE A SPINNING BEYBLADE, T3 STYLE")).toBe("Spinning beyblade");
    expect(titleTrack("teach me binary search")).toBe("Binary search");
    expect(titleTrack("what is a monad")).toBe("Monad");
  });

  test("an already-clean title is preserved (casing and acronyms intact, first letter capped)", () => {
    expect(titleTrack("Rust Ownership")).toBe("Rust Ownership");
    expect(titleTrack("the TCP handshake")).toBe("The TCP handshake");
    expect(titleTrack("newton's laws")).toBe("Newton's laws");
  });

  test("degenerate prose falls back to Untitled, and run-ons never end on a dangling stopword", () => {
    expect(titleTrack("!!!")).toBe("Untitled");
    expect(
      titleTrack("the complete history of the roman empire from founding to fall").endsWith("from"),
    ).toBe(false);
  });
});

describe("nearDuplicateTrack steers to an existing Track, mechanically", () => {
  const existing = [
    { id: "track:big-o-of-binary-search", topic: "big-O of binary search" },
    { id: "track:binary-search", topic: "teach me binary search" },
    { id: "track:rust", topic: "Rust" },
  ];

  test("a normalized-equal topic (different clothes) is an exact match and beats a substring", () => {
    // "BINARY SEARCH, T3 STYLE" normalizes to "binary search" — equal to the second entry even
    // though the FIRST entry would match on substring; exact wins regardless of list order.
    const m = nearDuplicateTrack("BINARY SEARCH, T3 STYLE", existing);
    expect(m?.id).toBe("track:binary-search");
  });

  test("a word-boundary refinement matches when the shorter side has at least two words", () => {
    // "binary search visually" contains the existing "binary search" (2 words) at a word boundary.
    const m = nearDuplicateTrack("explain binary search visually", [
      { id: "track:binary-search", topic: "binary search" },
    ]);
    expect(m?.id).toBe("track:binary-search");
  });

  test("a one-word overlap never swallows a focused Track (rust vs rust ownership)", () => {
    expect(
      nearDuplicateTrack("rust ownership", [{ id: "track:rust", topic: "Rust" }]),
    ).toBeUndefined();
  });

  test("a SUBJECT-MATTER extra word blocks the steer (binary search trees is not binary search)", () => {
    // The adversarial-review case for the plain-substring rule: "trees" is subject matter, not a
    // presentation modifier — folding BST into the binary-search Track would corrupt the knowledge
    // model. A false steer is worse than a duplicate Track.
    expect(
      nearDuplicateTrack("binary search trees", [
        { id: "track:binary-search", topic: "binary search" },
      ]),
    ).toBeUndefined();
  });

  test("multiple presentation-modifier extras still steer (the owner's real variants)", () => {
    const m = nearDuplicateTrack("binary search explained visually via animations", [
      { id: "track:binary-search", topic: "binary search" },
    ]);
    expect(m?.id).toBe("track:binary-search");
  });

  test("an unrelated topic matches nothing", () => {
    expect(nearDuplicateTrack("linear algebra", existing)).toBeUndefined();
  });

  test("normalizeTopic is the shared comparison key (framing, casing, tier noise all collapse)", () => {
    expect(normalizeTopic("ANIMATE A SPINNING BEYBLADE, T3 STYLE")).toBe(
      normalizeTopic("spinning beyblade"),
    );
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

  test("learn stores the clean mechanical title, never the raw request prose", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    await learn(
      inProcessCaller(d, "sA"),
      "ANIMATE A SPINNING BEYBLADE, T3 STYLE",
      deps("sA", clock),
    );
    const res = d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "ov",
      caller: "renderer",
      method: "subjectOverview",
      params: { nowMs: clock() },
      context: { nowMs: t },
    });
    expect(res.result.outcome).toBe("ok");
    const overview = (res.result as { outcome: "ok"; value: unknown }).value as {
      ungrouped: { id: string; topic: string }[];
    };
    expect(overview.ungrouped[0]?.topic).toBe("Spinning beyblade");
  });

  // Near-duplicate steering (live dogfood: 3 binary-search Tracks, 7 beyblade variants): a close
  // rephrasing resumes the existing Track instead of minting a new one, and says so via `steered`.
  test("a near-duplicate topic steers into the existing Track instead of minting a new one", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    const a = await learn(inProcessCaller(d, "sA"), "teach me binary search", deps("sA", clock));
    expect(a.track).toBe("track:binary-search");
    expect(a.steered).toBeUndefined();

    // A rephrased refinement: different slug, same topic — steered into the existing Track.
    const b = await learn(
      inProcessCaller(d, "sB"),
      "EXPLAIN BINARY SEARCH VISUALLY",
      deps("sB", clock),
    );
    expect(b.track).toBe(a.track);
    expect(b.reopened).toBe(true);
    expect(b.steered?.track).toBe(a.track);
    expect(b.steered?.topic).toBe("Binary search"); // the existing Track's stored (clean) title

    // A genuinely new focused topic under the same word ("rust" would be too broad to swallow it)
    // still mints its own Track — steering never collapses distinct threads.
    await learn(inProcessCaller(d, "sC"), "Rust", deps("sC", clock));
    const c = await learn(inProcessCaller(d, "sD"), "rust ownership", deps("sD", clock));
    expect(c.track).toBe("track:rust-ownership");
    expect(c.steered).toBeUndefined();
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

// The ask promise ("a quick answer … no syllabus") kept structurally: a quick ask that stayed a
// quick answer leaves NO Track residue; an ask that grew memory (the learner took the teach offer)
// or landed in an existing Track keeps it. Driven over the same in-process Dispatch as production.
describe("settleAsk — a quick ask leaves no Track residue", () => {
  function overviewTracks(d: Dispatch, nowMs: number): { id: string; topic: string }[] {
    const res = d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "ov",
      caller: "renderer",
      method: "subjectOverview",
      params: {},
      context: { nowMs },
    });
    expect(res.result.outcome).toBe("ok");
    const value = (res.result as { outcome: "ok"; value: unknown }).value as {
      subjects: { tracks: { id: string; topic: string }[] }[];
      ungrouped: { id: string; topic: string }[];
    };
    return [...value.subjects.flatMap((s) => s.tracks), ...value.ungrouped];
  }

  test("a pure quick ask deletes the Track it minted — the dashboard stays clean", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    const caller = inProcessCaller(d, "sA");
    const opened = await learn(caller, "what is a monad", deps("sA", clock), undefined, "answer");
    expect(opened.reopened).toBe(false);
    expect(overviewTracks(d, clock()).map((x) => x.id)).toContain("track:monad");

    expect(await settleAsk(caller, opened, deps("sA", clock))).toBe("cleaned");
    expect(overviewTracks(d, clock()).map((x) => x.id)).not.toContain("track:monad");
  });

  test("an escalated ask (memory was born) keeps the Track", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    const caller = inProcessCaller(d, "sA");
    const opened = await learn(caller, "what is a monad", deps("sA", clock), undefined, "answer");
    // The learner took the teach offer: the agent authored a Concept under the Track.
    const up = await caller.send(
      "upsertConcept",
      { id: "monad", label: "monad", track: opened.track, prereqs: [], session: "sA" },
      clock(),
    );
    expect(up.result.outcome).toBe("ok");

    expect(await settleAsk(caller, opened, deps("sA", clock))).toBe("kept");
    expect(overviewTracks(d, clock()).map((x) => x.id)).toContain("track:monad");
  });

  test("a steered ask never deletes the existing Track it landed in", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    await learn(inProcessCaller(d, "sA"), "binary search", deps("sA", clock));

    const caller = inProcessCaller(d, "sB");
    const opened = await learn(
      caller,
      "explain binary search visually",
      deps("sB", clock),
      undefined,
      "answer",
    );
    expect(opened.steered?.track).toBe("track:binary-search");

    expect(await settleAsk(caller, opened, deps("sB", clock))).toBe("kept");
    expect(overviewTracks(d, clock()).map((x) => x.id)).toContain("track:binary-search");
  });

  test("askClosingLine names the runnable conversion command, honest about what was saved", () => {
    const cleaned = askClosingLine("what is a monad", "cleaned");
    expect(cleaned).toContain('tuitor learn "Monad"');
    expect(cleaned).toContain("nothing saved");

    // A steered ask names the EXISTING Track's stored title, not the question's re-derivation.
    const kept = askClosingLine("explain binary search visually", "kept", "Binary search");
    expect(kept).toContain('saved under track "Binary search"');
    expect(kept).toContain('tuitor learn "Binary search"');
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

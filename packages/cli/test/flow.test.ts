import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import { type DispatchRequest, PROTOCOL_VERSION, type TrackSummary } from "@tuitor/schemas";
import {
  askClosingLine,
  type Caller,
  type FlowDeps,
  learn,
  nearDuplicateTrack,
  normalizeTopic,
  settleAsk,
  slugTrack,
  titleTrack,
} from "../src/flow";

// The learn/ask orchestration, driven over an in-process Dispatch exactly as it runs over the
// socket — no daemon process, no terminal, no tokens. The Caller seam is the only difference
// between this and production: here it wraps a Dispatch directly. The clock and id minters are
// injected, so every assertion is deterministic.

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

function okOf(d: Dispatch, method: string, params: unknown, nowMs: number, session?: string) {
  const res = d.handle({
    protocolVersion: PROTOCOL_VERSION,
    callId: `${method}-${nowMs}`,
    caller: "agent",
    method,
    params,
    context: { nowMs, session },
  });
  if (res.result.outcome !== "ok") throw new Error(`${method} did not answer ok`);
  return res.result.value;
}

const tracksOf = (d: Dispatch, nowMs: number) => okOf(d, "tracks", {}, nowMs) as TrackSummary[];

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

  // Track hygiene (live dogfood): visual verbs are request framing, not topic —
  // "ANIMATE A SPINNING BEYBLADE" and "spinning beyblade" must be the SAME Track.
  test("visual request verbs strip to the same identity", () => {
    expect(slugTrack("ANIMATE A SPINNING BEYBLADE")).toBe(slugTrack("spinning beyblade"));
    expect(slugTrack("draw the tcp handshake")).toBe(slugTrack("tcp handshake"));
  });
});

describe("titleTrack derives a clean display title, mechanically", () => {
  test("a shouted raw prompt with request framing becomes a clean topic-cased title", () => {
    expect(titleTrack("ANIMATE A SPINNING BEYBLADE")).toBe("Spinning beyblade");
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
    // "TEACH ME BINARY SEARCH!" normalizes to "binary search" — equal to the second entry even
    // though the FIRST entry would match on substring; exact wins regardless of list order.
    const m = nearDuplicateTrack("TEACH ME BINARY SEARCH!", existing);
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

  test("normalizeTopic is the shared comparison key (framing, casing, punctuation all collapse)", () => {
    expect(normalizeTopic("ANIMATE A SPINNING BEYBLADE!")).toBe(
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

  test("posture (G1) threads through learn -> learnTrack -> the Session", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    const postureOf = (session: string) =>
      (okOf(d, "trackState", {}, t, session) as { posture: string }).posture;
    // `tuitor ask` opens with posture "answer"; `tuitor learn` with "teach"; no posture is teach.
    await learn(inProcessCaller(d, "sA"), "big-O", deps("sA", clock), "answer");
    await learn(inProcessCaller(d, "sB"), "binary search", deps("sB", clock), "teach");
    await learn(inProcessCaller(d, "sC"), "rust", deps("sC", clock));
    expect([postureOf("sA"), postureOf("sB"), postureOf("sC")]).toEqual([
      "answer",
      "teach",
      "teach",
    ]);
  });

  test("learn stores the clean mechanical title, never the raw request prose", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    await learn(inProcessCaller(d, "sA"), "ANIMATE A SPINNING BEYBLADE", deps("sA", clock));
    expect(tracksOf(d, clock())[0]?.topic).toBe("Spinning beyblade");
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

  test("--mastery threads the target level through learn -> learnTrack -> the Track", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    await learn(inProcessCaller(d, "sA"), "Rust", deps("sA", clock), "teach", 5);
    await learn(inProcessCaller(d, "sB"), "Go", deps("sB", clock));
    const targetOf = (session: string) =>
      (okOf(d, "trackState", {}, t, session) as { targetLevel: number }).targetLevel;
    expect([targetOf("sA"), targetOf("sB")]).toEqual([5, 4]);
  });
});

// The ask promise ("a quick answer … records nothing") kept structurally: a quick ask that stayed a
// quick answer leaves NO Track residue; an ask that grew memory (the learner took the teach offer)
// or landed in an existing Track keeps it. Driven over the same in-process Dispatch as production.
describe("settleAsk — a quick ask leaves no Track residue", () => {
  const trackIds = (d: Dispatch, nowMs: number) => tracksOf(d, nowMs).map((x) => x.id);

  test("a pure quick ask deletes the Track it minted — the dashboard stays clean", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    const caller = inProcessCaller(d, "sA");
    const opened = await learn(caller, "what is a monad", deps("sA", clock), "answer");
    expect(opened.reopened).toBe(false);
    expect(trackIds(d, clock())).toContain("track:monad");

    expect(await settleAsk(caller, opened, deps("sA", clock))).toBe("cleaned");
    expect(trackIds(d, clock())).not.toContain("track:monad");
  });

  test("an escalated ask (memory was born) keeps the Track", async () => {
    const d = new Dispatch(openDb(":memory:"));
    let t = 1000;
    const clock = () => (t += 1000);
    const caller = inProcessCaller(d, "sA");
    const opened = await learn(caller, "what is a monad", deps("sA", clock), "answer");
    // A tutor turn was recorded under the Track: its plan and question are learner memory now.
    okOf(
      d,
      "tutorTurn",
      {
        turn: 1,
        plan: ["unit", "bind", "laws", "use"].map((id) => ({ id, label: id })),
        question: {
          concept: "unit",
          targetLevel: 1,
          form: "recall",
          kind: "free",
          text: "What does unit do?",
          modelAnswer: "wraps a value",
        },
      },
      clock(),
      "sA",
    );

    expect(await settleAsk(caller, opened, deps("sA", clock))).toBe("kept");
    expect(trackIds(d, clock())).toContain("track:monad");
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
      "answer",
    );
    expect(opened.steered?.track).toBe("track:binary-search");

    expect(await settleAsk(caller, opened, deps("sB", clock))).toBe("kept");
    expect(trackIds(d, clock())).toContain("track:binary-search");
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

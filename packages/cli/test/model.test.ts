import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import { type DispatchRequest, PROTOCOL_VERSION, SkillMap } from "@tuitor/schemas";
import { trackNamed } from "../src/index";

// `tuitor model [topic]` (spec 12 §6.4): the argument names a course by its topic as typed, and the
// screen paints the daemon's skillMap read. The levels themselves are tested in the daemon suite.

const TRACKS = [
  { id: "track:binary-search", topic: "Binary search" },
  { id: "track:rust-ownership", topic: "teach me Rust ownership" },
];

describe("trackNamed: a topic as typed resolves to its Track", () => {
  test("a Track id, a topic, a request-shaped topic", () => {
    expect(trackNamed("track:binary-search", TRACKS)).toBe("track:binary-search");
    expect(trackNamed("binary search", TRACKS)).toBe("track:binary-search");
    expect(trackNamed("BINARY SEARCH", TRACKS)).toBe("track:binary-search");
    expect(trackNamed("rust ownership", TRACKS)).toBe("track:rust-ownership");
  });

  test("an unknown topic resolves to nothing", () => {
    expect(trackNamed("quantum chromodynamics", TRACKS)).toBeUndefined();
  });
});

test("the skillMap route the CLI calls returns the SkillMap shape the screen paints", () => {
  const d = new Dispatch(openDb(":memory:"));
  const S = "s1";
  let n = 0;
  const send = (caller: "agent" | "renderer", method: string, params: Record<string, unknown>) => {
    const request: DispatchRequest = {
      protocolVersion: PROTOCOL_VERSION,
      callId: `c${n++}`,
      caller,
      method,
      params,
      context: { nowMs: 1000 + n, session: S },
    };
    const r = d.handle(request);
    if (r.result.outcome !== "ok") throw new Error(`${method}: ${JSON.stringify(r.result)}`);
    return r.result.value;
  };
  send("renderer", "learnTrack", {
    track: "t",
    topic: "Binary search",
    session: S,
    posture: "teach",
  });
  send("agent", "tutorTurn", {
    turn: 1,
    plan: [
      { id: "halving", label: "rule out half" },
      { id: "invariant", label: "target stays in range" },
      { id: "bounds", label: "lo and hi updates" },
      { id: "complexity", label: "why log n" },
    ],
    question: {
      concept: "halving",
      targetLevel: 1,
      form: "recall",
      kind: "mcq",
      text: "What does one comparison rule out?",
      options: ["half the range", "one item", "nothing"],
      answerIndex: 0,
      modelAnswer: "half the range",
    },
  });
  send("renderer", "answer", { kind: "text", text: "A" });
  const map = SkillMap.parse(send("renderer", "skillMap", { track: "t" }));
  expect(map.topic).toBe("Binary search");
  expect(map.concepts.map((c) => c.label)).toEqual([
    "rule out half",
    "target stays in range",
    "lo and hi updates",
    "why log n",
  ]);
  expect(map.concepts[0]).toMatchObject({ id: "halving", level: 0, provisional: 1, due: 0 });
  expect(map.overall).toBe(0);
});

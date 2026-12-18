import { describe, expect, test } from "bun:test";
import type { Digest } from "@tuitor/schemas";
import { type Script, ScriptError, ScriptedAgent } from "../src/index";

// The scripted adapter in isolation: it is a test fixture, so its own contract — match in
// order, fail loudly on divergence or exhaustion — is itself tested, including each edge the
// build-order step names. Every assertion here can fail if the matcher or cursor logic breaks.

function digest(over: Partial<Digest> = {}): Digest {
  return {
    version: 1,
    session: "s",
    reason: "learner_message",
    summaries: [],
    masteryDeltas: [],
    ...over,
  };
}

const proposeMove = {
  kind: "dispatch" as const,
  call: { method: "propose", params: { x: 1 } },
};

describe("ScriptedAgent", () => {
  test("returns the matched step's moves in order and advances the cursor", () => {
    const script: Script = [
      { match: { reason: "learner_message" }, moves: [proposeMove] },
      { match: { reason: "mechanical_burst" }, moves: [] },
    ];
    const agent = new ScriptedAgent(script);
    expect(agent.remaining()).toBe(2);
    expect(agent.receive(digest({ reason: "learner_message" }))).toEqual([proposeMove]);
    expect(agent.remaining()).toBe(1);
    expect(agent.receive(digest({ reason: "mechanical_burst" }))).toEqual([]);
    expect(agent.remaining()).toBe(0);
  });

  test("a Digest matching no script step is a loud ScriptError, never a silent skip", () => {
    const agent = new ScriptedAgent([{ match: { reason: "mechanical_burst" }, moves: [] }]);
    expect(() => agent.receive(digest({ reason: "learner_message" }))).toThrow(ScriptError);
    // The cursor did not advance — the step is still pending, so the error names step 0.
    expect(agent.remaining()).toBe(1);
  });

  test("a Digest after the script is exhausted is a loud ScriptError", () => {
    const agent = new ScriptedAgent([{ match: {}, moves: [] }]);
    agent.receive(digest());
    expect(agent.remaining()).toBe(0);
    expect(() => agent.receive(digest())).toThrow(/script exhausted/);
  });

  test("summaryIncludes requires every substring across the summary lines", () => {
    const agent = new ScriptedAgent([
      { match: { summaryIncludes: ["borrow", "7/10"] }, moves: [proposeMove] },
    ]);
    // One substring present, the other missing: no match.
    expect(() => agent.receive(digest({ summaries: ["borrow checker"] }))).toThrow(ScriptError);
  });

  test("summaryIncludes matches when the substrings are spread across lines", () => {
    const agent = new ScriptedAgent([
      { match: { summaryIncludes: ["borrow", "7/10"] }, moves: [proposeMove] },
    ]);
    expect(agent.receive(digest({ summaries: ["topic: borrow", "quiz answered 7/10"] }))).toEqual([
      proposeMove,
    ]);
  });

  test("an empty wildcard pattern matches any Digest", () => {
    const agent = new ScriptedAgent([{ match: {}, moves: [] }]);
    expect(agent.receive(digest({ reason: "mechanical_burst", session: "other" }))).toEqual([]);
  });

  test("session and reason both constrain the match", () => {
    const agent = new ScriptedAgent([
      { match: { reason: "mechanical_burst", session: "s1" }, moves: [] },
    ]);
    expect(() => agent.receive(digest({ reason: "mechanical_burst", session: "s2" }))).toThrow(
      ScriptError,
    );
  });

  test("an empty script throws on the first Digest (nothing to drive)", () => {
    const agent = new ScriptedAgent([]);
    expect(agent.remaining()).toBe(0);
    expect(() => agent.receive(digest())).toThrow(/script exhausted/);
  });
});

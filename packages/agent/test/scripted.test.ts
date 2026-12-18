import { describe, expect, test } from "bun:test";
import { DIGEST_VERSION, type Digest } from "@tuitor/schemas";
import { type Script, ScriptError, ScriptedAgent } from "../src/index";

// The scripted adapter in isolation: it is a test fixture, so its own contract — match in order,
// fail loudly on divergence or exhaustion — is itself tested. Every assertion here can fail if the
// matcher or cursor logic breaks.

function digest(text: string, session = "s"): Digest {
  return { version: DIGEST_VERSION, session, text };
}

const turnMove = { kind: "dispatch" as const, call: { method: "tutorTurn", params: { x: 1 } } };

describe("ScriptedAgent", () => {
  test("returns the matched step's moves in order and advances the cursor", () => {
    const script: Script = [
      { match: { textIncludes: ["hello"] }, moves: [turnMove] },
      { match: { textIncludes: ["bye"] }, moves: [] },
    ];
    const agent = new ScriptedAgent(script);
    expect(agent.remaining()).toBe(2);
    expect(agent.receive(digest("hello there"))).toEqual([turnMove]);
    expect(agent.remaining()).toBe(1);
    expect(agent.receive(digest("bye"))).toEqual([]);
    expect(agent.remaining()).toBe(0);
  });

  test("a Digest matching no script step is a loud ScriptError, never a silent skip", () => {
    const agent = new ScriptedAgent([{ match: { textIncludes: ["bye"] }, moves: [] }]);
    expect(() => agent.receive(digest("hello"))).toThrow(ScriptError);
    // The cursor did not advance — the step is still pending.
    expect(agent.remaining()).toBe(1);
  });

  test("a Digest after the script is exhausted is a loud ScriptError", () => {
    const agent = new ScriptedAgent([{ match: {}, moves: [] }]);
    agent.receive(digest("a"));
    expect(() => agent.receive(digest("b"))).toThrow(/script exhausted/);
  });

  test("textIncludes requires every substring", () => {
    const pattern = { textIncludes: ["borrow", "7/10"] };
    expect(() =>
      new ScriptedAgent([{ match: pattern, moves: [] }]).receive(digest("borrow")),
    ).toThrow(ScriptError);
    expect(
      new ScriptedAgent([{ match: pattern, moves: [turnMove] }]).receive(digest("borrow: 7/10")),
    ).toEqual([turnMove]);
  });

  test("an empty wildcard pattern matches any Digest", () => {
    const agent = new ScriptedAgent([{ match: {}, moves: [] }]);
    expect(agent.receive(digest("anything", "other"))).toEqual([]);
  });

  test("session and text both constrain the match", () => {
    const agent = new ScriptedAgent([{ match: { textIncludes: ["a"], session: "s1" }, moves: [] }]);
    expect(() => agent.receive(digest("a", "s2"))).toThrow(ScriptError);
  });

  test("an empty script throws on the first Digest (nothing to drive)", () => {
    const agent = new ScriptedAgent([]);
    expect(agent.remaining()).toBe(0);
    expect(() => agent.receive(digest("a"))).toThrow(/script exhausted/);
  });
});

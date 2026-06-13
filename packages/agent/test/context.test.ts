import { describe, expect, test } from "bun:test";
import type { Digest } from "@tuitor/schemas";
import {
  assemble,
  ContextBudgetError,
  type ConversationEntry,
  compact,
  estimateTokens,
  type FrozenContext,
  renderDigest,
} from "../src/index";

// The ContextAssembler tests (ADR-0011, doc 6 §6). These are pi-free and token-free by
// construction: the assembler is a pure function of its inputs, so the cache-discipline
// invariants — a byte-identical prefix across turns and a loud budget failure — are unit-testable
// with no model, no process, and no network. This is the file the ADR-0011 byte-identical-prefix
// test lives in.

// A small, readable frozen context fixture: two tutoring tools (enough to exercise deterministic
// tool serialization) plus a profile snapshot. Built once; never mutated — that is the point.
const FROZEN: FrozenContext = {
  systemPrompt: "You are a tutor.",
  profileSnapshot: "knows: nothing yet",
  tools: [
    {
      name: "mayReveal",
      description: "ask if reveal allowed",
      parameters: { type: "object", b: 2, a: 1 },
    },
    { name: "ratify", description: "ratify an item", parameters: { verdict: ["kept", "edited"] } },
  ],
};

function digest(summary: string): Digest {
  return {
    version: 1,
    session: "s1",
    reason: "learner_message",
    summaries: [summary],
    masteryDeltas: [{ concept: "closures", from: 0.4, to: 0.6 }],
  };
}

function canonical(messages: { role: string; text: string }[]): string {
  return JSON.stringify(messages);
}

describe("ContextAssembler — cache layout", () => {
  test("the assembled order is frozen prefix, then profile snapshot, then conversation", () => {
    const conv: ConversationEntry[] = [{ kind: "learner", text: "teach me" }];
    const { messages } = assemble(FROZEN, conv, 10_000);
    expect(messages[0]?.role).toBe("system"); // frozen prefix (system prompt + tools)
    expect(messages[0]?.text).toContain("You are a tutor.");
    expect(messages[0]?.text).toContain("mayReveal");
    expect(messages[1]?.role).toBe("user"); // profile snapshot
    expect(messages[1]?.text).toContain("knows: nothing yet");
    expect(messages[2]).toEqual({ role: "user", text: "teach me" });
  });

  test("tool parameter schemas serialize with sorted keys (deterministic prefix)", () => {
    // The first tool's params were given as {type, b, a}; the prefix must serialize them with
    // keys sorted, so a schema built in a different property order still produces the same bytes.
    const { prefix } = assemble(FROZEN, [], 10_000);
    expect(prefix[0]?.text).toContain('{"a":1,"b":2,"type":"object"}');
  });
});

describe("ContextAssembler — byte-identical prefix (the ADR-0011 test)", () => {
  test("the prefix is byte-equal across three consecutive turns", () => {
    // Three turns: each appends one more conversation entry. The prefix (frozen + snapshot) must
    // not shift by a single byte as the conversation grows.
    const turn1 = assemble(FROZEN, [{ kind: "learner", text: "a" }], 10_000);
    const turn2 = assemble(
      FROZEN,
      [
        { kind: "learner", text: "a" },
        { kind: "tutor", text: "b" },
      ],
      10_000,
    );
    const turn3 = assemble(
      FROZEN,
      [
        { kind: "learner", text: "a" },
        { kind: "tutor", text: "b" },
        { kind: "learner", text: "c" },
      ],
      10_000,
    );
    expect(canonical(turn1.prefix)).toBe(canonical(turn2.prefix));
    expect(canonical(turn2.prefix)).toBe(canonical(turn3.prefix));
  });

  test("the prefix stays byte-equal immediately after a Digest injection", () => {
    // A Digest arriving mid-session is appended (the cache-safe path); it must not touch the
    // prefix. Mastery changes ride the Digest, never the frozen profile snapshot (ADR-0011).
    const before = assemble(FROZEN, [{ kind: "learner", text: "a" }], 10_000);
    const after = assemble(
      FROZEN,
      [
        { kind: "learner", text: "a" },
        { kind: "digest", digest: digest("mastery rose") },
      ],
      10_000,
    );
    expect(canonical(after.prefix)).toBe(canonical(before.prefix));
    // And the Digest really did land in the appended conversation, not the prefix.
    expect(after.messages.at(-1)?.text).toContain("mastery rose");
    expect(after.messages.at(-1)?.text).toContain("closures 0.4→0.6");
  });
});

describe("ContextAssembler — token budget (loud, never silent)", () => {
  test("a context exactly at the budget passes", () => {
    const { usedTokens } = assemble(FROZEN, [], 10_000);
    // Re-assemble with the budget set to exactly the used count — the boundary must pass.
    expect(() => assemble(FROZEN, [], usedTokens)).not.toThrow();
  });

  test("a context one token over the budget fails loud, and the message names compact()", () => {
    const { usedTokens } = assemble(FROZEN, [], 10_000);
    // One below the used count is over budget by one token — the loud failure.
    let err: unknown;
    try {
      assemble(FROZEN, [], usedTokens - 1);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContextBudgetError);
    expect((err as Error).message).toContain("compact()");
    expect((err as ContextBudgetError).used).toBe(usedTokens);
    expect((err as ContextBudgetError).budget).toBe(usedTokens - 1);
  });

  test("the failure never silently truncates: messages are not returned when over budget", () => {
    // The contract is throw, not a shortened array. Proven by the absence of a return value.
    expect(() => assemble(FROZEN, [{ kind: "learner", text: "x".repeat(100000) }], 10)).toThrow(
      ContextBudgetError,
    );
  });
});

describe("ContextAssembler — compact() stub seam", () => {
  test("compact() throws a v0.1-stub error, never silently folds", () => {
    expect(() => compact([{ kind: "learner", text: "a" }])).toThrow(/v0.1 stub/);
  });
});

describe("ContextAssembler — deterministic helpers", () => {
  test("estimateTokens is deterministic and monotonic in length", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBeGreaterThan(estimateTokens("abcd"));
  });

  test("renderDigest is a stable string of summaries + mastery deltas + idle", () => {
    const d: Digest = {
      version: 1,
      session: "s",
      reason: "idle",
      summaries: ["learner idle 90s"],
      masteryDeltas: [{ concept: "borrow", from: 0.2, to: 0.3 }],
      idleMs: 90_000,
    };
    const rendered = renderDigest(d);
    expect(rendered).toBe("## Digest (woke: idle)\nlearner idle 90s\nborrow 0.2→0.3\nidle 90000ms");
    // Twice the same — no ambient state, no clock read.
    expect(renderDigest(d)).toBe(rendered);
  });
});

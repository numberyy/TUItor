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
  renderToolHistory,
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

describe("ContextAssembler — tool-history entries (bug H1: the agent sees its own prior moves)", () => {
  // The HIGHEST-leverage fix: before H1 the assembled context was digest|learner|tutor only, so on
  // each wake the agent never saw the tool calls it already made and re-bootstrapped from zero. A
  // `tool` ConversationEntry carries a compact ToolHistoryEntry that renders into the appended context.
  const placedTrack: ConversationEntry = {
    kind: "tool",
    entry: { version: 1, method: "placeTrack", outcome: "ok", summary: "Rust" },
  };
  const proposedSyllabus: ConversationEntry = {
    kind: "tool",
    entry: {
      version: 1,
      method: "proposeSyllabus",
      outcome: "ok",
      summary: "3 concepts: ownership, borrows, lifetimes",
    },
  };

  test("turn 2 SEES turn 1's tool moves (placeTrack, proposeSyllabus) in the assembled context", () => {
    // Turn 1 placed a Track and proposed a Syllabus; those moves were recorded onto the conversation.
    const turn1: ConversationEntry[] = [
      { kind: "digest", digest: digest("cold open") },
      placedTrack,
      proposedSyllabus,
    ];
    // Turn 2's wake re-assembles the SAME conversation (the next Digest just appends). The agent now
    // reads its own prior moves instead of a blank slate — the re-bootstrap churn cannot happen.
    const turn2 = assemble(
      FROZEN,
      [...turn1, { kind: "digest", digest: digest("turn 2") }],
      10_000,
    );
    const text = turn2.messages.map((m) => m.text).join("\n");
    expect(text).toContain("placeTrack → ok");
    expect(text).toContain("proposeSyllabus → ok");
    expect(text).toContain("3 concepts: ownership, borrows, lifetimes");
  });

  test("a tool entry renders as a `system` injection (the cache-safe append path, like a Digest)", () => {
    const { messages } = assemble(FROZEN, [placedTrack], 10_000);
    const last = messages.at(-1);
    expect(last?.role).toBe("system");
    expect(last?.text).toBe(renderToolHistory(placedTrack.entry));
    // The fingerprint appears ONCE now (H1: no `Rust (Rust)` double-render): the ok summary carries the
    // salient id and the entry drops the duplicate argsDigest, so renderToolHistory appends no parens.
    expect(last?.text).toBe("## Tool placeTrack → ok: Rust");
  });

  test("recording a tool move leaves the frozen prefix byte-identical (ADR-0011)", () => {
    // The whole H1 claim rests on this: tool history rides the append region, never the cached prefix.
    const before = assemble(FROZEN, [{ kind: "learner", text: "teach me" }], 10_000);
    const after = assemble(
      FROZEN,
      [{ kind: "learner", text: "teach me" }, placedTrack, proposedSyllabus],
      10_000,
    );
    expect(canonical(after.prefix)).toBe(canonical(before.prefix));
  });

  test("a refusal entry carries the refusal reason verbatim (so the agent knows to do otherwise)", () => {
    const refused: ConversationEntry = {
      kind: "tool",
      entry: {
        version: 1,
        method: "propose",
        outcome: "refusal",
        summary: "unknown misconception tag(s): borrow_vs_move; mint it first",
      },
    };
    const { messages } = assemble(FROZEN, [refused], 10_000);
    expect(messages.at(-1)?.text).toContain("propose → refusal");
    expect(messages.at(-1)?.text).toContain("mint it first");
  });

  test("a folded tool move survives the compact() head with its method + outcome (rewind-and-summarize)", () => {
    // placedTrack sits in the head (followed by 12 entries — more than the 8-entry keep-tail), so the
    // fold collapses it into the summary; its method + outcome must survive there, never -and-forget.
    const conv: ConversationEntry[] = [placedTrack];
    for (let i = 0; i < 12; i++) conv.push({ kind: "digest", digest: digest(`turn ${i}`) });
    const summary = (compact(conv)[0] as { text: string }).text;
    expect(summary).toContain("tool placeTrack → ok: Rust");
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

describe("ContextAssembler — compact() rewind-and-summarize fold (v0.2, ADR-0011)", () => {
  // A conversation longer than the keep-tail: a head of N digests/turns plus a verbatim tail.
  function longConversation(headCount: number): ConversationEntry[] {
    const head: ConversationEntry[] = [];
    for (let i = 0; i < headCount; i++) {
      head.push({ kind: "learner", text: `q${i}` });
      head.push({ kind: "digest", digest: digest(`answered ${i}`) });
    }
    const tail: ConversationEntry[] = [
      { kind: "learner", text: "recent-1" },
      { kind: "tutor", text: "recent-2" },
    ];
    return [...head, ...tail];
  }

  test("a conversation at or under the keep-tail is returned unchanged (nothing to fold)", () => {
    const conv: ConversationEntry[] = [
      { kind: "learner", text: "a" },
      { kind: "tutor", text: "b" },
    ];
    expect(compact(conv)).toEqual(conv);
  });

  test("the fold collapses the head into one summary and keeps the tail verbatim", () => {
    const conv = longConversation(20);
    const folded = compact(conv);
    // One summary entry + the trailing keep-tail entries, nothing more.
    expect(folded.length).toBe(1 + 8);
    expect(folded[0]?.kind).toBe("tutor");
    expect((folded[0] as { text: string }).text).toContain("## Earlier (folded)");
    // The last keep-tail entries survive byte-identically (rewind-and-summarize, never -and-forget).
    expect(folded.slice(1)).toEqual(conv.slice(conv.length - 8));
  });

  test("the fold is deterministic: same input → byte-identical fold", () => {
    const a = compact(longConversation(15));
    const b = compact(longConversation(15));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("Concept and Item anchors survive verbatim in the summary", () => {
    const conv: ConversationEntry[] = [];
    // A folded head whose digests name a Concept (mastery delta) and an Item (struggle burst).
    for (let i = 0; i < 12; i++) {
      conv.push({
        kind: "digest",
        digest: {
          version: 1,
          session: "s",
          reason: "learner_message",
          summaries: [`turn ${i}`],
          masteryDeltas: [{ concept: "concept-XYZ", from: 0.1, to: 0.2 }],
          struggle: { recentBurst: { item: "item-ABC", wrongResubmits: 2 } },
        },
      });
    }
    const summary = (compact(conv)[0] as { text: string }).text;
    // The ids the agent must still be able to anchor reviews to are preserved verbatim.
    expect(summary).toContain("concept-XYZ");
    expect(summary).toContain("item-ABC");
    expect(summary).toContain("anchors (concepts): concept-XYZ");
    expect(summary).toContain("anchors (items): item-ABC");
  });

  test("the prefix stays byte-identical after a fold (the ADR-0011 invariant, post-fold)", () => {
    const conv = longConversation(20);
    const before = assemble(FROZEN, conv, 10_000_000);
    const after = assemble(FROZEN, compact(conv), 10_000_000);
    // The fold touches only the conversation; the frozen prefix + snapshot do not move a byte.
    expect(canonical(after.prefix)).toBe(canonical(before.prefix));
  });

  test("the fold shrinks the assembled token count (it actually relieves the budget)", () => {
    const conv = longConversation(40);
    const before = assemble(FROZEN, conv, 10_000_000).usedTokens;
    const after = assemble(FROZEN, compact(conv), 10_000_000).usedTokens;
    expect(after).toBeLessThan(before);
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

  test("a struggle picture renders APPENDED after the v0.1 lines (cache-safe, append-only)", () => {
    const base: Digest = {
      version: 1,
      session: "s",
      reason: "learner_message",
      summaries: ["learner: stuck"],
      masteryDeltas: [{ concept: "borrow", from: 0.2, to: 0.3 }],
    };
    const withStruggle: Digest = {
      ...base,
      struggle: {
        recentBurst: { item: "i1", wrongResubmits: 3 },
        wrongStreaks: [{ item: "i1", streak: 2 }],
        hintDepth: [{ item: "i1", maxLevel: 3 }],
        immediateRevealRate: 0.5,
      },
    };
    const renderedBase = renderDigest(base);
    const rendered = renderDigest(withStruggle);
    // The v0.1 prefix is byte-identical: the struggle block is strictly appended, never inserted.
    expect(rendered.startsWith(renderedBase)).toBe(true);
    expect(rendered.slice(renderedBase.length)).toBe(
      "\n### Struggle" +
        "\nburst i1: 3 wrong resubmits" +
        "\nwrong-streak i1: 2" +
        "\nhint-depth i1: 3" +
        "\nimmediate-reveal rate 0.5",
    );
  });

  test("a Digest with no struggle renders byte-identically to the v0.1 shape (no drift)", () => {
    const d: Digest = {
      version: 1,
      session: "s",
      reason: "learner_message",
      summaries: ["learner: hi"],
      masteryDeltas: [],
    };
    expect(renderDigest(d)).toBe("## Digest (woke: learner_message)\nlearner: hi");
  });

  test("posture (G1) renders as a line right after the header, before summaries", () => {
    const ask: Digest = {
      version: 1,
      session: "s",
      reason: "learner_message",
      posture: "answer",
      summaries: ["learner: big-O of binary search"],
      masteryDeltas: [],
    };
    expect(renderDigest(ask)).toBe(
      "## Digest (woke: learner_message)\nposture: answer\nlearner: big-O of binary search",
    );
    const teach: Digest = {
      ...ask,
      posture: "teach",
      summaries: ["learner: Teach me binary search"],
    };
    expect(renderDigest(teach)).toBe(
      "## Digest (woke: learner_message)\nposture: teach\nlearner: Teach me binary search",
    );
  });

  test("a Digest without posture renders byte-identically to the no-posture shape (no drift)", () => {
    const d: Digest = {
      version: 1,
      session: "s",
      reason: "learner_message",
      summaries: ["learner: hi"],
      masteryDeltas: [],
    };
    // The posture line is OMITTED when absent — identical to the pre-G1 render (ADR-0011).
    expect(renderDigest(d)).toBe("## Digest (woke: learner_message)\nlearner: hi");
  });
});

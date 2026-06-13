import { describe, expect, test } from "bun:test";
import { type Event, EventKind } from "@tuitor/schemas";
import { EventDigest, WAKE_POLICY, WAKE_POLICY_VERSION, type WakePolicy } from "../src/index";

// EventDigest fake-clock tests (doc 6 §4; roadmap 01 test surface). No wall-clock anywhere:
// events carry their own `atMs`, window closure is driven by the next event's time or an
// explicit `tick(nowMs)`. Every threshold is exercised at its edge — exactly-at, one-before,
// one-after — and ordering (coalesced burst before an immediate wake) is asserted.

const POLICY = WAKE_POLICY;
const W = POLICY.coalesceWindowMs; // 5_000
const IDLE = POLICY.idleThresholdMs; // 90_000

function answered(atMs: number, item = "i", correct = true): Event {
  return { kind: "quiz_answered", atMs, item, correct };
}
function message(atMs: number, text = "why?"): Event {
  return { kind: "learner_message", atMs, text };
}

describe("Wake-policy table is pinned and exhaustive", () => {
  test("the policy version is 1 (a behavior change is a deliberate bump, not silent drift)", () => {
    expect(WAKE_POLICY_VERSION).toBe(1);
    expect(POLICY.version).toBe(1);
  });

  test("every event kind has a wake behavior (exhaustive over the EventKind union)", () => {
    for (const kind of EventKind.options) {
      expect(POLICY.behavior[kind]).toBeDefined();
    }
    // And no stray keys the union doesn't know about.
    expect(Object.keys(POLICY.behavior).sort()).toEqual([...EventKind.options].sort());
  });

  test("only the learner message is immediate; the mechanical kinds coalesce", () => {
    expect(POLICY.behavior.learner_message).toBe("immediate");
    expect(POLICY.behavior.quiz_answered).toBe("coalesce");
    expect(POLICY.behavior.hint_requested).toBe("coalesce");
    expect(POLICY.behavior.answer_revealed).toBe("coalesce");
  });
});

describe("Coalescing window closure at the boundary", () => {
  test("two events inside the window coalesce into one burst at flush", () => {
    const ed = new EventDigest("s");
    expect(ed.ingest(answered(0))).toEqual([]);
    expect(ed.ingest(answered(W - 1, "j", false))).toEqual([]); // one-before the edge: stays open
    const flushed = ed.flush();
    expect(flushed.length).toBe(1);
    expect(flushed[0]?.reason).toBe("mechanical_burst");
    expect(flushed[0]?.summaries.length).toBe(2);
  });

  test("an event exactly at the window edge closes the prior burst (inclusive close)", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0));
    // Exactly W later: the boundary case closes the first window, emitting its burst.
    const out = ed.ingest(answered(W, "j"));
    expect(out.length).toBe(1);
    expect(out[0]?.reason).toBe("mechanical_burst");
    expect(out[0]?.summaries.length).toBe(1); // only the first event was in the closed burst
    // The boundary event opened a fresh window; flushing yields it.
    const rest = ed.flush();
    expect(rest[0]?.summaries.length).toBe(1);
  });

  test("one-after the edge also closes (the edge is the earliest close, not the only one)", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0));
    const out = ed.ingest(answered(W + 1));
    expect(out.length).toBe(1);
    expect(out[0]?.reason).toBe("mechanical_burst");
  });

  test("tick exactly at the window edge closes the open burst; one-before does not", () => {
    const before = new EventDigest("s");
    before.ingest(answered(1000));
    expect(before.tick(1000 + W - 1)).toEqual([]); // one-before: still open
    const at = new EventDigest("s");
    at.ingest(answered(1000));
    const out = at.tick(1000 + W); // exactly at: closes
    expect(out.length).toBe(1);
    expect(out[0]?.reason).toBe("mechanical_burst");
  });
});

describe("Immediate wake bypasses the window and preserves ordering", () => {
  test("a learner message wakes immediately even with no pending burst", () => {
    const ed = new EventDigest("s");
    const out = ed.ingest(message(100, "explain closures"));
    expect(out.length).toBe(1);
    expect(out[0]?.reason).toBe("learner_message");
    expect(out[0]?.summaries[0]).toContain("explain closures");
  });

  test("an immediate-wake event arriving MID-window flushes the coalesced burst first, in order", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0, "a", true));
    ed.ingest(answered(100, "b", false)); // still inside the window, not yet emitted
    // A learner message lands mid-window: the burst must come out first, then the message —
    // nothing lost, nothing reordered.
    const out = ed.ingest(message(200, "wait, why?"));
    expect(out.length).toBe(2);
    expect(out[0]?.reason).toBe("mechanical_burst");
    expect(out[0]?.summaries.length).toBe(2);
    expect(out[0]?.summaries[0]).toContain("a");
    expect(out[0]?.summaries[1]).toContain("b");
    expect(out[1]?.reason).toBe("learner_message");
  });

  test("after a mid-window immediate wake, the window is empty (the burst was not double-counted)", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0));
    ed.ingest(message(100));
    expect(ed.flush()).toEqual([]); // nothing left buffered
  });

  test("a fresh mechanical event after an immediate wake opens a new window", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0));
    ed.ingest(message(100));
    ed.ingest(answered(200, "c"));
    const flushed = ed.flush();
    expect(flushed.length).toBe(1);
    expect(flushed[0]?.summaries.length).toBe(1);
    expect(flushed[0]?.summaries[0]).toContain("c");
  });
});

describe("Idle wake", () => {
  test("idle fires exactly at the threshold, not one-before", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0));
    ed.flush(); // clear the burst so only idle is in play
    expect(ed.tick(IDLE - 1)).toEqual([]); // one-before
    const out = ed.tick(IDLE); // exactly at
    expect(out.length).toBe(1);
    expect(out[0]?.reason).toBe("idle");
    expect(out[0]?.idleMs).toBe(IDLE);
  });

  test("a pending burst precedes an idle wake at the same tick (the burst happened first)", () => {
    // Window long-closed and idle past threshold at one tick: both fire, burst first.
    const ed = new EventDigest("s");
    ed.ingest(answered(0));
    const out = ed.tick(IDLE); // closes the burst AND crosses idle
    expect(out.length).toBe(2);
    expect(out[0]?.reason).toBe("mechanical_burst");
    expect(out[1]?.reason).toBe("idle");
  });

  test("idle wakes once per quiet stretch, not on every tick", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0));
    ed.flush();
    expect(ed.tick(IDLE).length).toBe(1);
    expect(ed.tick(IDLE + 1)).toEqual([]); // already woke; no re-wake
  });
});

describe("Digests compose Registrar records", () => {
  test("mastery deltas handed in ride the composed Digest", () => {
    const ed = new EventDigest("s");
    const out = ed.ingest(message(0, "hi"), {
      masteryDeltas: [{ concept: "closures", from: 0.4, to: 0.6 }],
    });
    expect(out[0]?.masteryDeltas).toEqual([{ concept: "closures", from: 0.4, to: 0.6 }]);
  });

  test("with no records a Digest carries an empty mastery delta list, never undefined", () => {
    const ed = new EventDigest("s");
    const out = ed.ingest(message(0));
    expect(out[0]?.masteryDeltas).toEqual([]);
  });
});

describe("Ordering is preserved across a longer burst", () => {
  test("summaries appear in arrival order", () => {
    const ed = new EventDigest("s");
    const events: Event[] = [
      answered(0, "q1", true),
      { kind: "hint_requested", atMs: 100, item: "q1", level: 1 },
      { kind: "hint_requested", atMs: 200, item: "q1", level: 2 },
      { kind: "answer_revealed", atMs: 300, item: "q1" },
    ];
    for (const e of events) ed.ingest(e);
    const flushed = ed.flush();
    expect(flushed[0]?.summaries).toEqual([
      "quiz q1 answered correctly",
      "hint 1 taken on q1",
      "hint 2 taken on q1",
      "answer revealed on q1",
    ]);
  });
});

describe("Custom policy still honors the contract", () => {
  test("a shorter window closes earlier; the table drives the behavior", () => {
    const tight: WakePolicy = { ...POLICY, coalesceWindowMs: 10 };
    const ed = new EventDigest("s", tight);
    ed.ingest(answered(0));
    const out = ed.ingest(answered(10)); // exactly at the tighter edge
    expect(out.length).toBe(1);
  });
});

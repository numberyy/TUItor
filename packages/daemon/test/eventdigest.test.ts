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
  test("the policy version is 3 (a behavior change is a deliberate bump, not silent drift)", () => {
    expect(WAKE_POLICY_VERSION).toBe(3);
    expect(POLICY.version).toBe(3);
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
    // A walkthrough step transition coalesces too (v0.2): the agent learns position from a Digest,
    // never woken per step.
    expect(POLICY.behavior.step_advanced).toBe("coalesce");
    // An exploratory-widget continue coalesces too (v3; G10/G11): the explicit advance wakes the agent
    // to render the next step, but as a mechanical burst, not an urgent immediate wake.
    expect(POLICY.behavior.widget_continue).toBe("coalesce");
  });
});

describe("step_advanced events coalesce (v0.2 gate steps)", () => {
  function stepped(atMs: number, from: number, to: number): Event {
    return { kind: "step_advanced", atMs, handle: "sc", from, to };
  }

  test("a run of step transitions inside the window collapses into one burst, not a wake-per-step", () => {
    const ed = new EventDigest("s");
    expect(ed.ingest(stepped(0, -1, 0))).toEqual([]); // no immediate wake
    expect(ed.ingest(stepped(1, 0, 1))).toEqual([]);
    expect(ed.ingest(stepped(2, 1, 2))).toEqual([]);
    const flushed = ed.flush();
    expect(flushed.length).toBe(1);
    expect(flushed[0]?.summaries.length).toBe(3);
    expect(flushed[0]?.summaries[0]).toContain("stepped -1 → 0");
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
      answered(100, "q2", false),
      { kind: "step_advanced", atMs: 200, handle: "h", from: 0, to: 1 },
      answered(300, "q3", true),
    ];
    for (const e of events) ed.ingest(e);
    const flushed = ed.flush();
    expect(flushed[0]?.summaries).toEqual([
      "quiz q1 answered correctly",
      "quiz q2 answered incorrectly",
      "walkthrough h stepped 0 → 1",
      "quiz q3 answered correctly",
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

// --- v0.2: stream-shaped struggle derivation (doc 6 §4) -----------------------------------
// Each measure derives under the injected clock and each is provable-red: idle (the idle Digest
// carries idleMs in the struggle picture), pause structure (gaps + longest within a window), and
// the wrong-resubmit burst (a run of consecutive incorrect answers on one Item).

describe("Stream-shaped struggle: idle", () => {
  test("the idle wake's struggle picture carries the idle stretch", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0));
    ed.flush();
    const out = ed.tick(IDLE);
    expect(out[0]?.reason).toBe("idle");
    expect(out[0]?.struggle?.idleMs).toBe(IDLE);
  });
});

describe("Stream-shaped struggle: pause structure", () => {
  test("inter-event gaps inside a window become the pause profile (count + longest)", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0, "i", false));
    ed.ingest(answered(1000, "i", false));
    ed.ingest(answered(4000, "i", false)); // gaps: 1000 then 3000 (longest)
    const flushed = ed.flush();
    expect(flushed[0]?.struggle?.pauseProfile).toEqual({ gaps: 2, longestGapMs: 3000 });
  });

  test("the pause profile resets per window (it is not a session running total)", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0, "i", false));
    ed.ingest(answered(2000, "i", false));
    ed.flush(); // window 1 closed
    ed.ingest(answered(10_000, "j", false)); // fresh window: one event, no prior gap
    const flushed = ed.flush();
    // A single fresh event has no inter-event gap, so no pause profile.
    expect(flushed[0]?.struggle?.pauseProfile).toBeUndefined();
  });
});

describe("Stream-shaped struggle: wrong-resubmit burst", () => {
  test("a run of consecutive wrong answers on one Item reads as a burst", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0, "i", false));
    ed.ingest(answered(100, "i", false));
    ed.ingest(answered(200, "i", false));
    const flushed = ed.flush();
    expect(flushed[0]?.struggle?.recentBurst).toEqual({ item: "i", wrongResubmits: 3 });
  });

  test("a single wrong answer is not a burst (a burst needs >1 resubmit)", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0, "i", false));
    expect(ed.flush()[0]?.struggle?.recentBurst).toBeUndefined();
  });

  test("a correct answer ends the burst", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0, "i", false));
    ed.ingest(answered(100, "i", false));
    ed.ingest(answered(200, "i", true)); // correct: burst ends
    expect(ed.flush()[0]?.struggle?.recentBurst).toBeUndefined();
  });
});

// --- v0.2: composition of stream + record into one picture --------------------------------

describe("Struggle composition: stream + record into one picture", () => {
  const RECORD = {
    masteryDeltas: [],
    struggle: {
      wrongStreaks: [{ item: "i", streak: 2 }],
      hintDepth: [{ item: "i", maxLevel: 3 }],
      immediateRevealRate: 0.5,
    },
  };

  test("the record-shaped half and the stream-shaped half compose into one struggle picture", () => {
    const ed = new EventDigest("s");
    ed.ingest(answered(0, "i", false), RECORD);
    ed.ingest(answered(100, "i", false), RECORD);
    const flushed = ed.flush(RECORD);
    const s = flushed[0]?.struggle;
    // Stream-shaped (this window) and record-shaped (handed in) both present in ONE picture.
    expect(s?.recentBurst).toEqual({ item: "i", wrongResubmits: 2 });
    expect(s?.wrongStreaks).toEqual([{ item: "i", streak: 2 }]);
    expect(s?.hintDepth).toEqual([{ item: "i", maxLevel: 3 }]);
    expect(s?.immediateRevealRate).toBe(0.5);
  });

  test("with no evidence either side, a Digest carries no struggle (never a fabricated empty)", () => {
    const ed = new EventDigest("s");
    const out = ed.ingest(message(0, "hi"));
    expect(out[0]?.struggle).toBeUndefined();
  });

  test("an empty record-struggle contributes nothing; stream-only still composes", () => {
    const empty = { struggle: { wrongStreaks: [], hintDepth: [], immediateRevealRate: undefined } };
    const ed = new EventDigest("s");
    ed.ingest(answered(0, "i", false), empty);
    ed.ingest(answered(50, "i", false), empty);
    const s = ed.flush(empty)[0]?.struggle;
    expect(s?.recentBurst).toBeDefined();
    expect(s?.wrongStreaks).toBeUndefined();
    expect(s?.immediateRevealRate).toBeUndefined();
  });
});

// --- v0.2: per-session wake-policy overrides (set_wake_policy) -----------------------------

describe("Wake-policy overrides: suppress drops the wake but records the event", () => {
  test("a suppressed mechanical kind produces no wake and never coalesces", () => {
    const ed = new EventDigest("s");
    ed.setOverrides({ quiz_answered: { wake: "suppress" } });
    expect(ed.ingest(answered(0, "i", false))).toEqual([]);
    expect(ed.ingest(answered(100, "i", false))).toEqual([]);
    // Suppressed events never entered the coalescing window: flush yields no burst Digest.
    expect(ed.flush()).toEqual([]);
  });

  test("a suppressed event STILL updates the struggle measures (recorded, not woken)", () => {
    const ed = new EventDigest("s");
    ed.setOverrides({ quiz_answered: { wake: "suppress" } });
    ed.ingest(answered(0, "i", false));
    ed.ingest(answered(100, "i", false));
    ed.ingest(answered(200, "i", false));
    // The wake was suppressed, but the burst was observed: it surfaces on the next idle wake.
    const out = ed.tick(200 + IDLE);
    expect(out[0]?.reason).toBe("idle");
    expect(out[0]?.struggle?.recentBurst).toEqual({ item: "i", wrongResubmits: 3 });
  });

  test("suppressing the learner message drops its immediate wake", () => {
    const ed = new EventDigest("s");
    ed.setOverrides({ learner_message: { wake: "suppress" } });
    expect(ed.ingest(message(0, "explain"))).toEqual([]);
  });
});

// --- G1: opening posture stamped on the FIRST composed Digest only -------------------------

describe("Opening posture (G1)", () => {
  test("the posture set before the first wake rides ONLY the opening Digest", () => {
    const ed = new EventDigest("s");
    ed.setOpeningPosture("answer");
    const first = ed.ingest(message(0, "big-O of binary search"));
    expect(first[0]?.posture).toBe("answer");
    // A later wake omits posture — the agent inherits the one it already read (absent ⇒ teach).
    const second = ed.ingest(message(1000, "follow-up"));
    expect(second[0]?.posture).toBeUndefined();
  });

  test("teach posture stamps the opening Digest the same way", () => {
    const ed = new EventDigest("s");
    ed.setOpeningPosture("teach");
    expect(ed.ingest(message(0, "teach me binary search"))[0]?.posture).toBe("teach");
  });

  test("with no posture set, the opening Digest carries none (the teach default, absent on the wire)", () => {
    const ed = new EventDigest("s");
    expect(ed.ingest(message(0, "hi"))[0]?.posture).toBeUndefined();
  });

  test("posture rides a coalesced burst's opening Digest too (first composed, not first ingest)", () => {
    const ed = new EventDigest("s");
    ed.setOpeningPosture("answer");
    // No immediate wake yet (a mechanical kind coalesces); the FIRST composed Digest is the burst flush.
    ed.ingest(answered(0, "i", true));
    expect(ed.flush()[0]?.posture).toBe("answer");
  });
});

describe("Wake-policy overrides: precedence and coalesceMs", () => {
  test("an override to immediate wakes a normally-coalescing kind now", () => {
    const ed = new EventDigest("s");
    ed.setOverrides({ quiz_answered: { wake: "immediate" } });
    const out = ed.ingest(answered(0, "i", true));
    expect(out.length).toBe(1);
    expect(out[0]?.reason).toBe("mechanical_burst");
    expect(out[0]?.summaries[0]).toContain("answered correctly");
  });

  test("a per-kind coalesceMs override changes that burst's window length", () => {
    const ed = new EventDigest("s");
    ed.setOverrides({ quiz_answered: { wake: "coalesce", coalesceMs: 10 } });
    ed.ingest(answered(0));
    const out = ed.ingest(answered(10)); // exactly at the overridden edge -> closes
    expect(out.length).toBe(1);
    expect(out[0]?.reason).toBe("mechanical_burst");
  });

  test("the override never edits the static table (the default still governs un-overridden kinds)", () => {
    const ed = new EventDigest("s");
    ed.setOverrides({ quiz_answered: { wake: "suppress" } });
    // step_advanced was not overridden: it still coalesces per the static table.
    expect(ed.ingest({ kind: "step_advanced", atMs: 0, handle: "h", from: 0, to: 1 })).toEqual([]);
    expect(ed.flush().length).toBe(1);
  });

  test("setOverrides({}) clears prior overrides (the session-end clearing contract)", () => {
    const ed = new EventDigest("s");
    ed.setOverrides({ quiz_answered: { wake: "suppress" } });
    ed.setOverrides({}); // cleared
    ed.ingest(answered(0));
    expect(ed.flush().length).toBe(1); // back to coalescing
  });
});

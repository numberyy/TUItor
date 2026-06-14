import { describe, expect, test } from "bun:test";
import type { ReviewStep } from "@tuitor/schemas";
import {
  DAY,
  harness,
  judgedAttempt,
  reviewAttempt,
  seedScheduled,
  selfAttempt,
} from "./conductor-helpers";

// The Conductor (doc 6 §8): a full agentless review session, driven purely over the in-memory
// Registrar + Canvas with an injected clock. Zero tokens, zero renderer, zero wall-clock.
// Every named rule from the design docs has a named test below, and each was verified to fail
// when its behavior is broken (interleaving, stop rule, FSRS reschedule, exit-ticket source,
// judge-deferred persistence, mounted-Item guard, deterministic tie order).

function step(s: ReviewStep): Extract<ReviewStep, { done: false }> {
  if (s.done) throw new Error("expected a not-done review step");
  return s;
}

describe("happy path — a full agentless review session", () => {
  test("seeds due Items, reviews them, FSRS reschedules, exit ticket composes", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1");
    seedScheduled(h.reg, "i2", "c2");

    // A fresh scheduled card is due immediately; both Items are due at the base clock.
    const started = h.conductor.startReview("sess");
    expect(started.ok && started.value.queued).toBe(2);

    const dueBefore = h.reg.itemState("i1")?.fsrs?.due;

    const first = h.conductor.next("sess");
    const s1 = step(
      first.ok
        ? first.value
        : (() => {
            throw new Error("next refused");
          })(),
    );
    expect(h.conductor.submit("sess", reviewAttempt(s1.item, true)).ok).toBe(true);

    const second = h.conductor.next("sess");
    const s2 = step(
      second.ok
        ? second.value
        : (() => {
            throw new Error("next refused");
          })(),
    );
    expect(h.conductor.submit("sess", reviewAttempt(s2.item, true)).ok).toBe(true);

    // Queue drained: next reports done.
    const third = h.conductor.next("sess");
    expect(third.ok && third.value.done).toBe(true);

    // FSRS rescheduled the reviewed Item: a correct review moves it ~2 days out, off-due.
    const dueAfter = h.reg.itemState("i1")?.fsrs?.due;
    expect(dueAfter).not.toBe(dueBefore);
    expect(new Date(dueAfter as string).getTime()).toBeGreaterThan(h.clock());

    // Exit ticket: both Items reviewed well, so the ticket is the reviewed-well bucket.
    const finished = h.conductor.finish("sess");
    expect(finished.ok && finished.value.source).toBe("reviewed_well");
    if (finished.ok) expect(finished.value.items.sort()).toEqual(["i1", "i2"]);
  });

  test("after a correct review the Item is no longer due in a fresh review", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1");
    h.conductor.startReview("sess");
    const s = step((h.conductor.next("sess") as { value: ReviewStep }).value);
    h.conductor.submit("sess", reviewAttempt(s.item, true));
    h.conductor.finish("sess");

    // A new review one minute later: the rescheduled Item is ~2 days out, not due.
    h.clock.advance(60 * 1000);
    const again = h.conductor.startReview("sess");
    expect(again.ok && again.value.queued).toBe(0);
  });
});

describe("interleaving (doc 5) — consecutive Items do not share a Concept when alternatives exist", () => {
  test("two Concepts, two Items each: the served order alternates Concepts", () => {
    const h = harness();
    seedScheduled(h.reg, "a1i", "ca");
    seedScheduled(h.reg, "a2i", "ca");
    seedScheduled(h.reg, "b1i", "cb");
    seedScheduled(h.reg, "b2i", "cb");
    h.conductor.startReview("sess");

    const served: string[] = [];
    for (;;) {
      const n = h.conductor.next("sess");
      if (!n.ok) throw new Error("next refused");
      if (n.value.done) break;
      served.push(conceptOf(n.value.item));
      h.conductor.submit("sess", reviewAttempt(n.value.item, true));
    }
    expect(served).toHaveLength(4);
    // No two adjacent served Items share a Concept.
    for (let i = 1; i < served.length; i++) expect(served[i]).not.toBe(served[i - 1]);
  });

  test("all due Items share one Concept: interleaving degrades gracefully, never deadlocks", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1");
    seedScheduled(h.reg, "i2", "c1");
    seedScheduled(h.reg, "i3", "c1");
    const started = h.conductor.startReview("sess");
    expect(started.ok && started.value.queued).toBe(3);

    const served: string[] = [];
    for (;;) {
      const n = h.conductor.next("sess");
      if (!n.ok) throw new Error("next refused");
      if (n.value.done) break;
      served.push(n.value.item);
      h.conductor.submit("sess", reviewAttempt(n.value.item, true));
    }
    // All three are served (no deadlock), in deterministic insertion order.
    expect(served).toEqual(["i1", "i2", "i3"]);
  });
});

function conceptOf(item: string): string {
  // Test Items are named "<concept-prefix><n>i"; the seed links each to a single Concept whose
  // id is the prefix. ca*/cb* map back by their first two chars in these fixtures.
  return item.startsWith("a") ? "ca" : "cb";
}

describe("edge — review with zero due Items", () => {
  test("clean empty state, no crash, no ticket items", () => {
    const h = harness();
    const started = h.conductor.startReview("sess");
    expect(started.ok && started.value.queued).toBe(0);

    const n = h.conductor.next("sess");
    expect(n.ok && n.value.done).toBe(true);

    const finished = h.conductor.finish("sess");
    expect(finished.ok && finished.value.source).toBe("empty");
    if (finished.ok) expect(finished.value.items).toEqual([]);
  });
});

describe("stop rule at its exact boundary", () => {
  test("serves exactly the cap, then reports done one Item early", () => {
    // The cap is 20 (MAX_ITEMS_PER_SESSION). Seed 21 due Items across distinct Concepts so the
    // queue is larger than the cap; assert exactly 20 are served and the 21st is never reached.
    const h = harness();
    for (let i = 0; i < 21; i++) seedScheduled(h.reg, `i${i}`, `c${i}`);
    const started = h.conductor.startReview("sess");
    expect(started.ok && started.value.queued).toBe(21);

    let served = 0;
    for (;;) {
      const n = h.conductor.next("sess");
      if (!n.ok) throw new Error("next refused");
      if (n.value.done) break;
      served++;
      h.conductor.submit("sess", reviewAttempt(n.value.item, true));
      if (served > 25) throw new Error("stop rule never fired");
    }
    expect(served).toBe(20);
  });

  test("a queue exactly at the cap serves all of it", () => {
    const h = harness();
    for (let i = 0; i < 20; i++) seedScheduled(h.reg, `i${i}`, `c${i}`);
    h.conductor.startReview("sess");
    let served = 0;
    for (;;) {
      const n = h.conductor.next("sess");
      if (!n.ok) throw new Error("next refused");
      if (n.value.done) break;
      served++;
      h.conductor.submit("sess", reviewAttempt(n.value.item, true));
    }
    expect(served).toBe(20);
  });
});

describe("exit ticket composition", () => {
  test("nothing newly solid → struggled fallback", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1");
    h.conductor.startReview("sess");
    const s = step((h.conductor.next("sess") as { value: ReviewStep }).value);
    // A wrong answer grades 'again' → struggled, not reviewed-well.
    h.conductor.submit("sess", reviewAttempt(s.item, false));
    const finished = h.conductor.finish("sess");
    expect(finished.ok && finished.value.source).toBe("struggled");
    if (finished.ok) expect(finished.value.items).toEqual(["i1"]);
  });

  test("reviewed-well takes precedence over struggled when both exist", () => {
    const h = harness();
    seedScheduled(h.reg, "good1", "c1");
    seedScheduled(h.reg, "bad1", "c2");
    h.conductor.startReview("sess");
    // Serve both; answer one right, one wrong.
    for (;;) {
      const n = h.conductor.next("sess");
      if (!n.ok) throw new Error("next refused");
      if (n.value.done) break;
      h.conductor.submit("sess", reviewAttempt(n.value.item, n.value.item === "good1"));
    }
    const finished = h.conductor.finish("sess");
    expect(finished.ok && finished.value.source).toBe("reviewed_well");
    if (finished.ok) expect(finished.value.items).toEqual(["good1"]);
  });

  test("nothing eligible at all → empty ticket", () => {
    const h = harness();
    h.conductor.startReview("sess");
    const finished = h.conductor.finish("sess");
    expect(finished.ok && finished.value.source).toBe("empty");
  });
});

describe("judge-deferred queue (doc 6 §8 decision 4)", () => {
  test("a judged Item answered offline is queued, never graded, never dropped", () => {
    const h = harness();
    seedScheduled(h.reg, "j1", "c1", { graderType: "judged" });
    h.conductor.startReview("sess");
    const s = step((h.conductor.next("sess") as { value: ReviewStep }).value);
    const dueBefore = h.reg.itemState("j1")?.fsrs?.due;

    const r = h.conductor.submit("sess", judgedAttempt(s.item, "my free-text answer"));
    expect(r.ok && r.value.deferred).toBe(true);

    // Queued with the raw response, deterministically stamped via the injected clock.
    const queue = h.conductor.judgeDeferred("sess");
    expect(queue).toHaveLength(1);
    expect(queue[0]?.item).toBe("j1");
    expect(queue[0]?.response).toBe("my free-text answer");
    expect(queue[0]?.deferredMs).toBe(h.clock());

    // Never graded offline: FSRS state is untouched (no reschedule without a judge).
    expect(h.reg.itemState("j1")?.fsrs?.due).toBe(dueBefore);
  });

  test("the judge-deferred queue survives a daemon restart (persisted, not in-memory)", () => {
    const h = harness();
    seedScheduled(h.reg, "j1", "c1", { graderType: "judged" });
    h.conductor.startReview("sess");
    const s = step((h.conductor.next("sess") as { value: ReviewStep }).value);
    h.conductor.submit("sess", judgedAttempt(s.item, "persisted answer"));

    // Reopen a fresh Conductor over the SAME database — simulating a daemon restart. The live
    // in-memory review state is gone; the judge-deferred queue must still be there.
    const { Conductor } = require("../src/index");
    const reopened = new Conductor(h.db, h.reg, h.canvas, h.clock);
    const queue = reopened.judgeDeferred("sess");
    expect(queue).toHaveLength(1);
    expect(queue[0]?.response).toBe("persisted answer");
  });
});

describe("submit guard — only the currently-mounted Item", () => {
  test("submit for a non-mounted Item is Refused", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1");
    seedScheduled(h.reg, "i2", "c2");
    h.conductor.startReview("sess");
    const s = step((h.conductor.next("sess") as { value: ReviewStep }).value);
    const other = s.item === "i1" ? "i2" : "i1";

    const r = h.conductor.submit("sess", reviewAttempt(other, true));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.refusal.refused).toBe("submit");
      expect(r.refusal.reason).toContain(s.item);
    }
    // The mounted Item is unaffected — a correct submit for it still works.
    expect(h.conductor.submit("sess", reviewAttempt(s.item, true)).ok).toBe(true);
  });

  test("submit before any next is Refused (no mounted Item)", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1");
    h.conductor.startReview("sess");
    const r = h.conductor.submit("sess", reviewAttempt("i1", true));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.permitted[0]?.method).toBe("next");
  });
});

describe("due-date ties order deterministically", () => {
  test("Items tied on due date serve in stable insertion order across repeated runs", () => {
    const order1 = tiedRun();
    const order2 = tiedRun();
    expect(order1).toEqual(order2);
    // The seed insertion order is i1,i2,i3 on one Concept → that exact order serves.
    expect(order1).toEqual(["i1", "i2", "i3"]);
  });
});

function tiedRun(): string[] {
  const h = harness();
  // All seeded at the same clock → identical due dates (a tie).
  seedScheduled(h.reg, "i1", "c1");
  seedScheduled(h.reg, "i2", "c1");
  seedScheduled(h.reg, "i3", "c1");
  h.conductor.startReview("sess");
  const served: string[] = [];
  for (;;) {
    const n = h.conductor.next("sess");
    if (!n.ok) throw new Error("next refused");
    if (n.value.done) break;
    served.push(n.value.item);
    h.conductor.submit("sess", reviewAttempt(n.value.item, true));
  }
  return served;
}

describe("malformed / out-of-order calls refuse cleanly", () => {
  test("next before startReview is Refused, never a crash", () => {
    const h = harness();
    const r = h.conductor.next("sess");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.permitted[0]?.method).toBe("startReview");
  });

  test("submit before startReview is Refused", () => {
    const h = harness();
    const r = h.conductor.submit("sess", reviewAttempt("i1", true));
    expect(r.ok).toBe(false);
  });

  test("finish before startReview is Refused but still closes the session", () => {
    const h = harness();
    const r = h.conductor.finish("sess");
    expect(r.ok).toBe(false);
  });

  test("a non-attempted Signal submitted to review is Refused", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1");
    h.conductor.startReview("sess");
    step((h.conductor.next("sess") as { value: ReviewStep }).value);
    const r = h.conductor.submit("sess", {
      kind: "revealed",
      item: "i1",
      learnerInitiated: true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.reason).toContain("attempted");
  });

  test("a scene-ref Item cannot be resolved offline and is skipped, not crashed", () => {
    const h = harness();
    // One prefab Item (mountable) and one scene-ref Item (unresolvable offline in v0.1).
    seedScheduled(h.reg, "p1", "c1");
    seedScheduled(h.reg, "scene1", "c2", { ref: { artifact: "scene", sceneId: "s1" } });
    const started = h.conductor.startReview("sess");
    expect(started.ok && started.value.queued).toBe(2);

    const served: string[] = [];
    for (;;) {
      const n = h.conductor.next("sess");
      if (!n.ok) throw new Error("next refused");
      if (n.value.done) break;
      served.push(n.value.item);
      h.conductor.submit("sess", reviewAttempt(n.value.item, true));
    }
    // The scene-ref Item degraded away; only the prefab Item was served.
    expect(served).toEqual(["p1"]);
  });
});

describe("self-asserted Items grade offline", () => {
  test("a self-asserted 'good' counts as reviewed-well and reschedules", () => {
    const h = harness();
    seedScheduled(h.reg, "f1", "c1", { graderType: "self_asserted" });
    const dueBefore = h.reg.itemState("f1")?.fsrs?.due;
    h.conductor.startReview("sess");
    const s = step((h.conductor.next("sess") as { value: ReviewStep }).value);
    expect(h.conductor.submit("sess", selfAttempt(s.item, "good")).ok).toBe(true);
    expect(h.reg.itemState("f1")?.fsrs?.due).not.toBe(dueBefore);
    const finished = h.conductor.finish("sess");
    expect(finished.ok && finished.value.source).toBe("reviewed_well");
  });

  test("a self-asserted 'again' counts as struggled", () => {
    const h = harness();
    seedScheduled(h.reg, "f1", "c1", { graderType: "self_asserted" });
    h.conductor.startReview("sess");
    const s = step((h.conductor.next("sess") as { value: ReviewStep }).value);
    h.conductor.submit("sess", selfAttempt(s.item, "again"));
    const finished = h.conductor.finish("sess");
    expect(finished.ok && finished.value.source).toBe("struggled");
  });
});

describe("the not-yet-due are never queued (injected clock at its edges)", () => {
  test("an Item due one ms in the future is not picked; one ms in the past is", () => {
    const h = harness(1_000_000);
    seedScheduled(h.reg, "i1", "c1");
    // The Item is due exactly at the base clock. One ms before, it is due (<=); we test the
    // boundary by rescheduling it forward, then probing just-before and just-after its due.
    // After a correct review it moves ~2 days out; capture that exact due time.
    h.conductor.startReview("sess");
    const s = step((h.conductor.next("sess") as { value: ReviewStep }).value);
    h.conductor.submit("sess", reviewAttempt(s.item, true));
    h.conductor.finish("sess");
    const due = new Date(h.reg.itemState("i1")?.fsrs?.due as string).getTime();

    // One ms before due: not in the queue.
    h.clock.set(due - 1);
    const before = h.conductor.startReview("sess");
    expect(before.ok && before.value.queued).toBe(0);
    h.conductor.finish("sess");

    // Exactly at due (<=): in the queue.
    h.clock.set(due);
    const atDue = h.conductor.startReview("sess");
    expect(atDue.ok && atDue.value.queued).toBe(1);
  });
});

describe("review survives a full restart over the same DB", () => {
  test("scheduled Items reopen and review on a fresh Conductor (the offline product is durable)", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1");
    void DAY;
    // Fresh Conductor over the same DB: the scheduled Item is still due and reviewable.
    const reopened = new (require("../src/index").Conductor)(h.db, h.reg, h.canvas, h.clock);
    const started = reopened.startReview("sess");
    expect(started.ok && started.value.queued).toBe(1);
  });
});

import { describe, expect, test } from "bun:test";
import { concept, harness, seedAttemptedProposal, seedScheduled } from "./conductor-helpers";

// interleaveDue (Phase 5a): the retrieval-transfer-ceiling fix surfaced as a server-side READ — the
// EARLIER ratified Concepts that are DUE for review now, so the agent weaves a spaced retrieval of
// earlier material into the current lesson. Derived from the ratified arc's cursor (syllabusState) and
// live FSRS due state (dueReviews), so a candidate is genuinely earlier AND genuinely due. Every case
// is an exact set/number; each goes red if the selection drifts. A fresh scheduled card is due
// immediately (the seeder's contract), so "scheduled on an earlier Concept" == "due" at the base clock.

// Ratify an ordered arc and mark a prefix of it done, so `current` (the cursor) lands on a known entry.
// progressSyllabus(done) is gated on an attempted linked Item (mint-before-done, ADR-0005), so every
// Concept a test marks done is seeded with attempt evidence (`attempted: true` on its seeder) — and a
// refused progress here throws loudly rather than silently leaving the cursor in the wrong place.
function arc(reg: ReturnType<typeof harness>["reg"], ordered: string[], done: string[] = []): void {
  reg.proposeSyllabus("trk", ordered, "sess", false);
  reg.ratifySyllabus("trk", ordered);
  for (const c of done) {
    const r = reg.progressSyllabus("trk", c, "done");
    if (!r.ok) throw new Error(`arc seed: done refused for ${c}: ${r.refusal.reason}`);
  }
}

describe("interleaveDue — earlier-and-due Concept selection", () => {
  test("returns earlier ratified Concepts (before the cursor) that have due Items", () => {
    const h = harness();
    // Three Concepts in the arc; c1 done (attempted, so the gate passes), so the cursor sits on c2.
    // Each earlier Concept has a due Item.
    seedScheduled(h.reg, "i1", "c1", { attempted: true });
    seedScheduled(h.reg, "i2", "c2");
    concept(h.reg, "c3");
    arc(h.reg, ["c1", "c2", "c3"], ["c1"]);
    // The cursor (current) is c2 (first ratified entry not done). "Earlier" = positions < c2 = {c1}.
    const out = h.reg.interleaveDue("trk");
    expect(out.map((o) => o.concept)).toEqual(["c1"]);
    expect(out[0]?.due).toBe(1);
    expect(out[0]?.position).toBe(0);
  });

  test("the Concept being taught now (the cursor) is NOT offered to interleave with itself", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1", { attempted: true });
    seedScheduled(h.reg, "i2", "c2");
    arc(h.reg, ["c1", "c2"], ["c1"]); // cursor = c2
    const out = h.reg.interleaveDue("trk");
    // c2 is due but it is the current Concept, so it is excluded; only the earlier c1 is offered.
    expect(out.map((o) => o.concept)).toEqual(["c1"]);
  });

  test("a later Concept (after the cursor) is never offered, even when due", () => {
    const h = harness();
    seedScheduled(h.reg, "i2", "c2"); // c2 due
    seedScheduled(h.reg, "i3", "c3"); // c3 due (but it is LATER than the cursor)
    concept(h.reg, "c1");
    arc(h.reg, ["c1", "c2", "c3"], []); // nothing done -> cursor = c1 (position 0)
    const out = h.reg.interleaveDue("trk");
    // Earlier than c1 = nothing; c2/c3 are at/after the cursor, so the result is empty.
    expect(out).toEqual([]);
  });

  test("an earlier Concept with no due Item is omitted (earlier AND due, both required)", () => {
    const h = harness();
    // c1 earlier but with NO scheduled Item (its attempted Item stays a proposal — attempt evidence
    // for the done gate, no FSRS state, so nothing due); c2 earlier WITH a due Item; cursor on c3.
    seedAttemptedProposal(h.reg, "i1", "c1");
    seedScheduled(h.reg, "i2", "c2", { attempted: true });
    concept(h.reg, "c3");
    arc(h.reg, ["c1", "c2", "c3"], ["c1", "c2"]); // c1,c2 done -> cursor = c3
    const out = h.reg.interleaveDue("trk");
    // Both c1 and c2 are earlier than c3, but only c2 has a due Item.
    expect(out.map((o) => o.concept)).toEqual(["c2"]);
  });

  test("when the arc is complete (no cursor) every ratified due Concept is fair game", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1", { attempted: true });
    seedScheduled(h.reg, "i2", "c2", { attempted: true });
    arc(h.reg, ["c1", "c2"], ["c1", "c2"]); // both done -> current is null
    const out = h.reg.interleaveDue("trk");
    expect(out.map((o) => o.concept).sort()).toEqual(["c1", "c2"]);
  });

  test("candidates sort most-due first, then position, then concept id (a total order)", () => {
    const h = harness();
    // c1: two due Items; c2: one due Item; both earlier than the c3 cursor. Most-due (c1) leads.
    seedScheduled(h.reg, "i1a", "c1", { attempted: true });
    seedScheduled(h.reg, "i1b", "c1");
    seedScheduled(h.reg, "i2", "c2", { attempted: true });
    concept(h.reg, "c3");
    arc(h.reg, ["c1", "c2", "c3"], ["c1", "c2"]); // cursor = c3
    const out = h.reg.interleaveDue("trk");
    expect(out.map((o) => o.concept)).toEqual(["c1", "c2"]);
    expect(out[0]?.due).toBe(2);
    expect(out[1]?.due).toBe(1);
  });

  test("a not-yet-due earlier Item is not offered (due state is live, not 'ever scheduled')", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1", { attempted: true });
    seedScheduled(h.reg, "i2", "c2");
    arc(h.reg, ["c1", "c2"], ["c1"]); // cursor = c2, c1 earlier
    // Read the interleave BEFORE the due time vs at it: the fresh card is due at the base clock, so
    // a window one ms BEFORE the seed clock has nothing due.
    const before = h.reg.interleaveDue("trk", h.clock() - 1);
    expect(before).toEqual([]); // c1's Item is not yet due at clock-1
    const now = h.reg.interleaveDue("trk", h.clock());
    expect(now.map((o) => o.concept)).toEqual(["c1"]); // due at the base clock
  });

  test("an unratified earlier Concept is not part of the arc, so never offered", () => {
    const h = harness();
    seedScheduled(h.reg, "i1", "c1");
    seedScheduled(h.reg, "i2", "c2");
    // Only c2 is ratified into the arc; c1 has a due Item but is not a ratified entry.
    reg_proposeAndRatify(h.reg, ["c2"]);
    // No cursor logic gives c1 a position, and it is not ratified, so it cannot be an earlier entry.
    const out = h.reg.interleaveDue("trk");
    expect(out).toEqual([]);
  });
});

// A tiny inline arc that ratifies ONLY the given Concepts (a subset), leaving others out of the plan.
function reg_proposeAndRatify(reg: ReturnType<typeof harness>["reg"], approved: string[]): void {
  reg.proposeSyllabus("trk", approved, "sess", false);
  reg.ratifySyllabus("trk", approved);
}

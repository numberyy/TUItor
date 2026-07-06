import { describe, expect, test } from "bun:test";
import type { DispatchResponse } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// Syllabus routes reachable by the agent caller (audit P0-3; plans/11 §1). The daemon already owns
// the Syllabus; these routes carry no `callers` restriction, so the agent (a KNOWN_CALLER) reaches
// them through the same Dispatch front door. Adopting the shared ProgressSyllabusParams also tightens
// `status` from a free-form string to the untouched|in_progress|done vocabulary the signal names.

function seed() {
  const d = new Dispatch(openDb(":memory:"));
  const S = "syl";
  let t = 1000;
  const call = (m: string, p: unknown, caller: "agent" | "renderer" = "agent") =>
    d.handle(req(m, p, t++, `c${t}`, S, caller));
  call("openTrack", { id: "trk", topic: "Rust", session: S });
  call("openSession", { id: S, track: "trk" });
  for (const id of ["c1", "c2"])
    call("upsertConcept", { id, label: id, track: "trk", prereqs: [], session: S });
  return { d, S, call };
}

function ok(r: DispatchResponse) {
  expect(r.result.outcome).toBe("ok");
}

// Propose one Item linked to `concept` in a fresh Activity (no schedule — ratification gates
// scheduling, never attempts). Used to give a Concept the attempt surface the done gate reads.
function proposeItemOn(
  call: ReturnType<typeof seed>["call"],
  item: string,
  concept: string,
  activity: string,
): void {
  call("openActivity", { id: activity, session: "syl", kind: "quiz" });
  call("propose", {
    session: "syl",
    proposal: {
      id: item,
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: [concept],
      activityId: activity,
    },
  });
}

// Record one graded attempt on `item` through the ordinary record route — the server-side fact
// (item_attempts) the mint-before-done gate reads.
function attemptItem(call: ReturnType<typeof seed>["call"], item: string, activity: string): void {
  ok(
    call("record", {
      session: "syl",
      signal: {
        kind: "attempted",
        item,
        activity,
        response: "a",
        outcome: { adapter: "deterministic", correct: true },
        hintsUsed: 0,
        context: "lesson",
      },
    }),
  );
}

describe("Syllabus routes are agent-callable through Dispatch", () => {
  test("the agent caller may propose, ratify, and progress a Syllabus", () => {
    const { call } = seed();
    ok(call("proposeSyllabus", { track: "trk", concepts: ["c1", "c2"], session: "syl" }));
    ok(call("ratifySyllabus", { track: "trk", approved: ["c1", "c2"] }));
    // done requires a real attempt on a linked Item (mint-before-done, ADR-0005) — the honest persona
    // attempts the checkpoint before advancing.
    proposeItemOn(call, "i1", "c1", "act1");
    attemptItem(call, "i1", "act1");
    ok(call("progressSyllabus", { track: "trk", concept: "c1", status: "done" }));
  });

  test("progressSyllabus now Refuses an out-of-vocab status (tightened to the enum)", () => {
    const { call } = seed();
    ok(call("proposeSyllabus", { track: "trk", concepts: ["c1"], session: "syl" }));
    const r = call("progressSyllabus", { track: "trk", concept: "c1", status: "halfway" });
    expect(r.result.outcome).toBe("refusal");
  });

  // The agent cannot know the canonical Track slug (the CLI mints it; the agent never sees it). A
  // wrong-guess slug must resolve to the session's own Track, NOT hit the syllabus_entries FK and
  // wedge the cold-open turn with an internal error. Mirrors upsertConcept/mount's session-resolve.
  test("a wrong-guess track slug resolves to the session's Track instead of wedging", () => {
    const { call } = seed();
    ok(
      call("proposeSyllabus", {
        track: "track:rust-guessed-wrong",
        concepts: ["c1", "c2"],
        session: "syl",
      }),
    );
    ok(call("ratifySyllabus", { track: "whatever", approved: ["c1", "c2"] }));
    proposeItemOn(call, "i1", "c1", "act1");
    attemptItem(call, "i1", "act1");
    ok(call("progressSyllabus", { track: "nope", concept: "c1", status: "done" }));
  });

  // The other FK leg: an un-upserted Concept id must Refuse cleanly (steer the agent to upsert it)
  // rather than throw on the concept_id FK and wedge the turn.
  test("proposeSyllabus Refuses an unknown Concept id (no FK throw)", () => {
    const { call } = seed();
    const r = call("proposeSyllabus", { track: "trk", concepts: ["c1", "ghost"], session: "syl" });
    expect(r.result.outcome).toBe("refusal");
  });
});

// interleaveDue route (Phase 5a): the agent-callable READ that drives interleaving — the earlier
// ratified Concepts that are due now. `track` resolves to the session's Track when omitted, like the
// decay/syllabus reads. A read returning Concept ids + numbers only, no taint seam.
describe("interleaveDue route is agent-callable through Dispatch", () => {
  // Schedule one due Item on `concept` via the same propose -> ratify -> schedule flow the agent uses.
  // A fresh scheduled card is due immediately, so the Item is a due interleave candidate at once.
  // `attempted` records the attempt while the Item is still a proposal (no FSRS state yet), so the
  // Concept gains the done gate's attempt evidence WITHOUT consuming the fresh card's dueness.
  function scheduleItem(
    call: ReturnType<typeof seed>["call"],
    id: string,
    concept: string,
    activity: string,
    attempted = false,
  ): void {
    proposeItemOn(call, id, concept, activity);
    if (attempted) attemptItem(call, id, activity);
    call("ratify", { item: id, verdict: "kept" });
    call("schedule", { item: id });
  }

  test("returns the earlier ratified Concept that is due; later/current are excluded", () => {
    const { call } = seed();
    scheduleItem(call, "i1", "c1", "act1", true);
    scheduleItem(call, "i2", "c2", "act2");
    ok(call("proposeSyllabus", { track: "trk", concepts: ["c1", "c2"], session: "syl" }));
    ok(call("ratifySyllabus", { track: "trk", approved: ["c1", "c2"] }));
    ok(call("progressSyllabus", { track: "trk", concept: "c1", status: "done" })); // cursor -> c2
    const r = call("interleaveDue", {}); // track resolves to the session's Track
    ok(r);
    const value = r.result.outcome === "ok" ? r.result.value : undefined;
    const interleave = (value as { interleave: { concept: string; due: number }[] }).interleave;
    expect(interleave.map((i) => i.concept)).toEqual(["c1"]);
    expect(interleave[0]?.due).toBe(1);
  });

  test("empty when nothing earlier is due", () => {
    const { call } = seed();
    // Only the current Concept (c1) has a due Item; nothing earlier than the cursor.
    scheduleItem(call, "i1", "c1", "act1");
    ok(call("proposeSyllabus", { track: "trk", concepts: ["c1", "c2"], session: "syl" }));
    ok(call("ratifySyllabus", { track: "trk", approved: ["c1", "c2"] })); // cursor = c1
    const r = call("interleaveDue", { track: "trk" });
    ok(r);
    const value = r.result.outcome === "ok" ? r.result.value : undefined;
    expect((value as { interleave: unknown[] }).interleave).toEqual([]);
  });
});

// Mint-before-done (ADR-0005): progressSyllabus advancing a Concept to `done` is a Registrar
// precondition, not a prompt promise — a taught Concept must reach an ATTEMPTED retrieval before the
// lesson moves past it. The gate reads item_attempts (the same server-side fact mayReveal /
// mayAdvanceGate read), where every attempt Signal lands — graded, judged, and self-graded alike —
// so any honest attempt satisfies it and no caller claim can.
//
// Mutation check: each test pins one edge of the gate. Deleting the predicate in
// Registrar.progressSyllabus turns "refuses done" red; widening it to count merely-linked (proposed/
// scheduled but unattempted) Items instead of item_attempts rows turns it red too; gating statuses
// other than `done` turns "in_progress is ungated" red; dropping the ratifySyllabus steer (the
// learner-initiated skip) turns the trap test's permitted assertion red; and routing
// syllabus_progressed around the gate turns the Signal-path test red.
describe("mint-before-done — progressSyllabus(done) requires an attempted retrieval (ADR-0005)", () => {
  function arc(call: ReturnType<typeof seed>["call"]) {
    ok(call("proposeSyllabus", { track: "trk", concepts: ["c1", "c2"], session: "syl" }));
    ok(call("ratifySyllabus", { track: "trk", approved: ["c1", "c2"] }));
  }
  function refusalOf(r: DispatchResponse) {
    expect(r.result.outcome).toBe("refusal");
    if (r.result.outcome !== "refusal") throw new Error("expected a refusal");
    return r.result.refusal;
  }

  test("done with a linked but never-attempted Item is Refused, steering to mount + the skip", () => {
    const { call } = seed();
    arc(call);
    proposeItemOn(call, "i1", "c1", "act1"); // linked, never attempted
    const refusal = refusalOf(
      call("progressSyllabus", { track: "trk", concept: "c1", status: "done" }),
    );
    // The steer is concrete: it names the Concept, says a retrieval attempt is required, and lists
    // the permitted moves (mount a linked Item; keep in_progress; the learner-initiated skip).
    expect(refusal.refused).toBe("progressSyllabus");
    expect(refusal.reason).toContain("c1");
    expect(refusal.reason).toContain("attempt");
    const methods = refusal.permitted.map((p) => p.method);
    expect(methods).toContain("mount");
    expect(methods).toContain("ratifySyllabus");
    // The gate refused, so the entry did NOT move: the cursor still sits on c1.
    const v = call("syllabusState", { track: "trk" });
    expect(v.result.outcome === "ok" && (v.result.value as { current: string }).current).toBe("c1");
  });

  test("done with NO linked Item steers to propose first (an honest permitted move)", () => {
    const { call } = seed();
    arc(call);
    const refusal = refusalOf(
      call("progressSyllabus", { track: "trk", concept: "c1", status: "done" }),
    );
    const methods = refusal.permitted.map((p) => p.method);
    expect(methods).toContain("propose"); // no Item to mount yet — "mount one" would be an empty steer
    expect(methods).toContain("ratifySyllabus");
  });

  test("a graded attempt on a linked Item opens the gate (even on a still-proposed Item)", () => {
    const { call } = seed();
    arc(call);
    proposeItemOn(call, "i1", "c1", "act1");
    attemptItem(call, "i1", "act1"); // ratification gates scheduling, never attempts (plans/09)
    ok(call("progressSyllabus", { track: "trk", concept: "c1", status: "done" }));
    const v = call("syllabusState", { track: "trk" });
    expect(v.result.outcome === "ok" && (v.result.value as { current: string }).current).toBe("c2");
  });

  test("a self-graded flashcard attempt also counts — any attempt Signal is an attempt", () => {
    const { call } = seed();
    arc(call);
    call("openActivity", { id: "act1", session: "syl", kind: "flashcard" });
    call("propose", {
      session: "syl",
      proposal: {
        id: "f1",
        graderType: "self_asserted",
        prompt: "Front?",
        body: { format: "flashcard", back: "Back" },
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["c1"],
        activityId: "act1",
      },
    });
    ok(
      call("record", {
        session: "syl",
        signal: {
          kind: "attempted",
          item: "f1",
          activity: "act1",
          response: "self",
          outcome: { adapter: "self_asserted", selfGrade: "good" },
          hintsUsed: 0,
          context: "lesson",
        },
      }),
    );
    ok(call("progressSyllabus", { track: "trk", concept: "c1", status: "done" }));
  });

  test("in_progress and untouched are ungated — only the terminal done transition is guarded", () => {
    const { call } = seed();
    arc(call);
    ok(call("progressSyllabus", { track: "trk", concept: "c1", status: "in_progress" }));
    ok(call("progressSyllabus", { track: "trk", concept: "c1", status: "untouched" }));
  });

  test("the learner is never trapped: the steered skip (re-ratify without the Concept) moves on", () => {
    const { call } = seed();
    arc(call);
    refusalOf(call("progressSyllabus", { track: "trk", concept: "c1", status: "done" }));
    // The schema has no skipped status, so the skip IS the consent move the Refusal steers to:
    // re-ratify the plan without c1. The cursor then lands on c2 — the arc moves past the Concept.
    ok(call("ratifySyllabus", { track: "trk", approved: ["c2"] }));
    const v = call("syllabusState", { track: "trk" });
    expect(v.result.outcome === "ok" && (v.result.value as { current: string }).current).toBe("c2");
  });

  test("the syllabus_progressed Signal path runs the same gate — no bypass through record", () => {
    const { call } = seed();
    arc(call);
    const r = call("record", {
      session: "syl",
      signal: { kind: "syllabus_progressed", track: "trk", concept: "c1", status: "done" },
    });
    const refusal = refusalOf(r);
    expect(refusal.refused).toBe("progressSyllabus");
    expect(refusal.reason).toContain("c1");
  });
});

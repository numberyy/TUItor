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

describe("Syllabus routes are agent-callable through Dispatch", () => {
  test("the agent caller may propose, ratify, and progress a Syllabus", () => {
    const { call } = seed();
    ok(call("proposeSyllabus", { track: "trk", concepts: ["c1", "c2"], session: "syl" }));
    ok(call("ratifySyllabus", { track: "trk", approved: ["c1", "c2"] }));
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
  function scheduleItem(
    call: ReturnType<typeof seed>["call"],
    id: string,
    concept: string,
    activity: string,
  ): void {
    call("openActivity", { id: activity, session: "syl", kind: "quiz" });
    call("propose", {
      session: "syl",
      proposal: {
        id,
        graderType: "deterministic",
        prompt: "Which?",
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: [concept],
        activityId: activity,
      },
    });
    call("ratify", { item: id, verdict: "kept" });
    call("schedule", { item: id });
  }

  test("returns the earlier ratified Concept that is due; later/current are excluded", () => {
    const { call } = seed();
    scheduleItem(call, "i1", "c1", "act1");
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

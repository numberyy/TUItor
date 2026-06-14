import { describe, expect, test } from "bun:test";
import type { DispatchResponse } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { req } from "./helpers";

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

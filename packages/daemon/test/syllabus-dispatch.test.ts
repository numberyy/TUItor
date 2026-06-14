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
});

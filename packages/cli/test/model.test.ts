import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import { type DispatchRequest, PROTOCOL_VERSION } from "@tuitor/schemas";
import { buildConceptGraphView } from "../src/index";

// `tuitor model` (D-9; v0.4): the open learner model screen reads conceptGraph + listMisconceptions and
// the CLI re-labels prereq ids for the screen. The view-builder is pure and the screen's data spine, so
// it is unit-tested here; the daemon-side numbers are tested in the daemon suite, and the full live
// resume is the integration driver's job (live.test.ts). buildConceptGraphView is the seam the screen
// and resumeConceptLive's seed both ride.

// A daemon conceptGraph node (prereqs as Concept IDS) — the shape the route returns.
const NODES = [
  {
    id: "c1",
    label: "Borrowing",
    mastery: 0.6,
    stability: 4.2,
    dropInDays: 3.4,
    prereqs: [],
  },
  {
    id: "c2",
    label: "Lifetimes",
    mastery: undefined,
    stability: undefined,
    dropInDays: undefined,
    prereqs: ["c1", "ghost"],
  },
];

describe("buildConceptGraphView assembles the screen's data from the two daemon reads", () => {
  test("resolves prereq IDS to LABELS, keeps the daemon's Concept order, threads the numbers through", () => {
    const view = buildConceptGraphView("track:rust", NODES, [
      { label: "borrow-after-move", description: "moved is dead" },
    ]);
    expect(view.track).toBe("track:rust");
    expect(view.concepts.map((c) => c.id)).toEqual(["c1", "c2"]); // daemon order preserved
    expect(view.concepts[0]?.mastery).toBe(0.6);
    expect(view.concepts[0]?.dropInDays).toBe(3.4);
    expect(view.concepts[1]?.mastery).toBeUndefined(); // unexplored, never a fake 0
    // "c1" resolves to its label; an unknown prereq id degrades to the bare id, never vanishing.
    expect(view.concepts[1]?.prereqs).toEqual(["Borrowing", "ghost"]);
    expect(view.misconceptions).toEqual([
      { label: "borrow-after-move", description: "moved is dead" },
    ]);
  });

  test("the conceptGraph route the CLI calls returns the node shape the builder consumes", () => {
    // The real route over an in-process Dispatch — proves the CLI's reads line up with the daemon's
    // contract (the screen breaks silently if the field names drift). A Track with one bare Concept.
    const d = new Dispatch(openDb(":memory:"));
    const S = "s1";
    const send = (method: string, params: Record<string, unknown>, id: string) => {
      const request: DispatchRequest = {
        protocolVersion: PROTOCOL_VERSION,
        callId: id,
        caller: "renderer",
        method,
        params,
        context: { nowMs: 1000, session: S },
      };
      return d.handle(request);
    };
    send("openTrack", { id: "t", topic: "Rust", session: S }, "0");
    send("openSession", { id: S, track: "t" }, "1");
    send("upsertConcept", { id: "c", label: "Borrow", track: "t", prereqs: [], session: S }, "2");
    const r = send("conceptGraph", { track: "t", nowMs: 1000 }, "3");
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome !== "ok") throw new Error("unreachable");
    const nodes = (r.result.value as { concepts: typeof NODES }).concepts;
    const view = buildConceptGraphView("t", nodes, []);
    expect(view.concepts.map((c) => c.label)).toEqual(["Borrow"]);
    expect(view.concepts[0]?.mastery).toBeUndefined(); // no attempts → unexplored
  });
});

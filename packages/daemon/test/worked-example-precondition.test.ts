import { describe, expect, test } from "bun:test";
import type { DispatchResponse } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// Empty-worked-example precondition (live-dogfood BUG 3). A worked-example with NO steps is pedagogically
// void: the renderer walks an ordered step sequence, so zero steps renders as an instant terminal "done"
// stub with nothing studied. The guarantee lives in a PRECONDITION (Registrar.mayMountWorkedExample),
// invoked from the mount dispatch seam — a teachable Refusal the agent can act on, the mayMountTeachingScene
// posture. The transcript's actual leak came through PROPOSE's artifactRef (a loose z.record that accepts
// {version:1} with no steps), which offline review re-mounts as the dead stub — so the propose seam is
// guarded too. A healthy worked-example (>=1 step) is untouched on both paths.

function outcome(r: DispatchResponse): "ok" | "refusal" | "error" {
  return r.result.outcome;
}

// Seed a session with a Track, Concept, and Activity (the propose path needs a Concept + Activity).
function seed() {
  const d = new Dispatch(openDb(":memory:"));
  const S = "wep";
  let t = 1000;
  const call = (m: string, p: unknown) => d.handle(req(m, p, t++, `c${t}`, S));
  call("openTrack", { id: "trk", topic: "BinarySearch", session: S });
  call("openSession", { id: S, track: "trk" });
  call("upsertConcept", {
    id: "c1",
    label: "Binary search",
    track: "trk",
    prereqs: [],
    session: S,
  });
  call("openActivity", { id: "a", session: S, kind: "lesson" });
  return { d, S, call };
}

// A worked-example mount artifact carrying valid composed props EXCEPT its steps[] (supplied per test).
function workedExample(steps: { content: string; predict?: { predictPrompt: string } }[]) {
  return {
    kind: "prefab" as const,
    name: "worked-example",
    props: {
      version: 1,
      prompt: "Walk the search",
      steps,
      item: "i1",
      activity: "a",
      context: "lesson" as const,
      hints: HINTS,
    },
  };
}

// A full valid ItemProposal whose artifactRef is overridable per test.
function proposal(artifactRef: unknown) {
  return {
    id: "i1",
    graderType: "deterministic" as const,
    prompt: "Where does the next midpoint land?",
    body: MCQ,
    hints: HINTS,
    artifactRef,
    conceptLinks: ["c1"],
    activityId: "a",
  };
}

describe("Registrar.mayMountWorkedExample — an empty worked-example is a pedagogy Refusal at mount", () => {
  test("a worked-example mount with steps:[] is REFUSED with a pedagogy reason (no steps / pedagogically void)", () => {
    const { call } = seed();
    const r = call("mount", { handle: "we", artifact: workedExample([]), concept: "c1" });
    expect(outcome(r)).toBe("refusal");
    if (r.result.outcome === "refusal") {
      expect(r.result.refusal.refused).toBe("mount");
      expect(r.result.refusal.reason).toContain("no steps");
      expect(r.result.refusal.reason).toContain("pedagogically void");
      // The refusal names a usable mount alternative (the mayMountTeachingScene shape).
      expect(r.result.refusal.permitted[0]?.method).toBe("mount");
    }
  });

  test("a worked-example mount with >=1 step still mounts (the guard bites ONLY the empty case)", () => {
    const { call } = seed();
    const r = call("mount", {
      handle: "we",
      artifact: workedExample([{ content: "check the middle index" }]),
      concept: "c1",
    });
    expect(outcome(r)).toBe("ok");
  });
});

describe("propose seam — an empty worked-example artifactRef is Refused (offline-review dead-stub door)", () => {
  test("a propose whose artifactRef is a worked-example with {version:1} (no steps) is REFUSED naming the field", () => {
    const { call } = seed();
    const ref = { artifact: "prefab", name: "worked-example", props: { version: 1 } };
    const r = call("propose", { proposal: proposal(ref), session: "wep" });
    expect(outcome(r)).toBe("refusal");
    if (r.result.outcome === "refusal") {
      // The empty case gets the teachable pedagogy reason (not the raw Zod min(1) message), naming the
      // rule — the shared mayMountWorkedExample precondition the mount route uses, so the dead stub that
      // offline review re-mounts is refused at propose, before it is ever stored.
      expect(r.result.refusal.reason).toContain("no steps");
      expect(r.result.refusal.reason).toContain("pedagogically void");
      expect(r.result.refusal.permitted[0]?.method).toBe("mount");
    }
  });

  test("a propose with a VALID worked-example artifactRef (>=1 step) still proposes ok", () => {
    const { call } = seed();
    const ref = {
      artifact: "prefab",
      name: "worked-example",
      props: {
        version: 1,
        prompt: "Walk the search",
        steps: [{ content: "check the middle index" }],
        item: "i1",
        activity: "a",
        context: "lesson",
        hints: HINTS,
      },
    };
    expect(outcome(call("propose", { proposal: proposal(ref), session: "wep" }))).toBe("ok");
  });

  test("a propose with a non-worked-example (quiz) artifactRef is left untouched — proposes ok", () => {
    // The defensive check is scoped to worked-example refs only; the loose quiz REF stub (the historical
    // metadata shape used across the suite) is never deep-validated at propose, so it still proposes.
    const { call } = seed();
    expect(outcome(call("propose", { proposal: proposal(REF), session: "wep" }))).toBe("ok");
  });
});

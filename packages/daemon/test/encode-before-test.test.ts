import { describe, expect, test } from "bun:test";
import {
  COUPLED_PRETEST_ALTERNATIVE,
  type DispatchResponse,
  ENCODE_FIRST_ALTERNATIVE,
  type Scene,
} from "@tuitor/schemas";
import { ENCODING_PREFABS } from "../src/dispatch";
import { Dispatch, openDb } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// Encode-before-test gate (audit P0-1; pre-v1 audit §2c; ADR-0005). The load-bearing pedagogy fix:
// the FIRST interactive quiz mounted against a Concept with NO prior encoding event this session
// (scene/worked-example/flashcard) is premature retrieval, not retrieval practice — Refused with the
// encode-first / coupled-pretest alternatives, server-side state immutable to a caller's claim (the
// mayReveal posture). Encoding first, OR authoring it as one coupled-pretest unit, passes.

function ok(r: DispatchResponse): unknown {
  expect(r.result.outcome).toBe("ok");
  if (r.result.outcome !== "ok") throw new Error("expected ok");
  return r.result.value;
}
function refusal(r: DispatchResponse) {
  expect(r.result.outcome).toBe("refusal");
  if (r.result.outcome !== "refusal") throw new Error("expected refusal");
  return r.result.refusal;
}

const SCENE: Scene = {
  version: 1,
  root: { type: "text", id: "t", spans: [{ text: "binary search checks the middle" }] },
  steps: [],
};

// Seed a session with a Track, Concept, Activity, and a proposed quiz Item linked to that Concept.
// The Item is PROPOSED (item_concepts rows exist), so the daemon resolves its Concept server-side —
// the gate fires. Returns a `call` helper bound to the session and an advancing injected clock.
function seed(concept = "c1", item = "i1") {
  const d = new Dispatch(openDb(":memory:"));
  const S = "ebt";
  let t = 1000;
  const call = (m: string, p: unknown) => d.handle(req(m, p, t++, `c${t}`, S));
  call("openTrack", { id: "trk", topic: "BinarySearch", session: S });
  call("openSession", { id: S, track: "trk" });
  call("upsertConcept", {
    id: concept,
    label: "Binary search",
    track: "trk",
    prereqs: [],
    session: S,
  });
  call("openActivity", { id: "a", session: S, kind: "quiz" });
  call("propose", {
    proposal: {
      id: item,
      graderType: "deterministic",
      prompt: "Where does the next midpoint land?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: [concept],
      activityId: "a",
    },
    session: S,
  });
  return { d, S, call };
}

// A schema-valid quiz props record (mount-props validation runs FIRST in the mount route, before the
// encode-before-test gate): the gate Refusals below must trip on the GATE, not on invalid props, and
// the post-encoding mounts must clear the props check to reach `ok` — so the quiz carries real props.
const quiz = (item: string) => ({
  kind: "prefab" as const,
  name: "quiz",
  props: {
    item,
    activity: "a",
    prompt: "Where does the next midpoint land?",
    context: "lesson" as const,
    hints: HINTS,
    mode: MCQ,
  },
});

describe("Registrar.mayMountInteractive — server-side encoding state, mirrors mayReveal", () => {
  test("a cold interactive quiz on a never-encoded Concept is REFUSED with the encode-first + coupled-pretest alternatives", () => {
    const { call } = seed();
    const r = refusal(call("mount", { handle: "q", artifact: quiz("i1"), concept: "c1" }));
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain("c1");
    expect(r.permitted).toEqual([ENCODE_FIRST_ALTERNATIVE, COUPLED_PRETEST_ALTERNATIVE]);
  });

  // Refusal ergonomics (live-dogfood): the reason must name the CONCRETE next move, not just the rule —
  // an agent hit this gate repeatedly because "encode it first" never said which artifacts count. The
  // reason string names EVERY encoding shape the mount route records (a scene by kind, plus each
  // ENCODING_PREFABS member — walked here from the dispatch set itself, so a prefab added there without
  // updating the steer fails this test) and the literal escape-hatch param, `coupledPretest: true`.
  test("the encode-before-test reason names every encoding artifact kind and the coupledPretest param (sync-checked)", () => {
    const { call } = seed();
    const r = refusal(call("mount", { handle: "q", artifact: quiz("i1"), concept: "c1" }));
    expect(r.reason).toContain("scene");
    for (const prefab of ENCODING_PREFABS) expect(r.reason).toContain(prefab);
    // The steer names the Concept to encode as a literal mount param the agent can copy.
    expect(r.reason).toContain('concept set to one of them (e.g. "c1")');
    expect(r.reason).toContain("coupledPretest: true");
  });

  test("scene-first then quiz: the scene ENCODES the Concept, so the quiz then mounts", () => {
    const { call } = seed();
    ok(call("mount", { handle: "sc", artifact: { kind: "scene", scene: SCENE }, concept: "c1" }));
    ok(call("mount", { handle: "q", artifact: quiz("i1"), concept: "c1" }));
  });

  test("a coupled-pretest unit mounts WITHOUT prior encoding", () => {
    const { call } = seed();
    ok(call("mount", { handle: "q", artifact: quiz("i1"), concept: "c1", coupledPretest: true }));
  });

  test("the Concept is resolved from the quiz's Item even when `concept` is omitted (no dodging the gate)", () => {
    const { call } = seed();
    // No `concept` declared, but props.item is the proposed i1 → daemon resolves c1 → still gated.
    const r = refusal(call("mount", { handle: "q", artifact: quiz("i1") }));
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain("c1");
  });

  test("encoding a DIFFERENT Concept does not unlock a cold quiz on this one (Concept-scoped)", () => {
    const { call } = seed("c1", "i1");
    // Encode an unrelated Concept, then try the c1 quiz — still cold for c1.
    ok(
      call("mount", { handle: "sc", artifact: { kind: "scene", scene: SCENE }, concept: "other" }),
    );
    const r = refusal(call("mount", { handle: "q", artifact: quiz("i1"), concept: "c1" }));
    expect(r.refused).toBe("mount");
  });

  test("a worked-example mount encodes the Concept (it is an encoding event, not an assessment)", () => {
    const { call } = seed();
    const wexample = {
      kind: "prefab" as const,
      name: "worked-example",
      props: {
        version: 1,
        prompt: "Walk the search",
        steps: [{ content: "check the middle" }],
        item: "i1",
        activity: "a",
        context: "lesson" as const,
        hints: HINTS,
      },
    };
    ok(call("mount", { handle: "we", artifact: wexample, concept: "c1" }));
    ok(call("mount", { handle: "q", artifact: quiz("i1"), concept: "c1" }));
  });

  test("a flashcard mount encodes the Concept (its front shown), so a following quiz mounts", () => {
    const { call } = seed();
    const flashcard = {
      kind: "prefab" as const,
      name: "flashcard",
      props: {
        item: "i1",
        front: "midpoint?",
        back: "the middle index",
        activity: "a",
        context: "lesson" as const,
        hints: HINTS,
      },
    };
    ok(call("mount", { handle: "fc", artifact: flashcard, concept: "c1" }));
    ok(call("mount", { handle: "q", artifact: quiz("i1"), concept: "c1" }));
  });

  test("an editor (code exercise) ENCODES the Concept — it is itself the practice, never gated, and a following quiz mounts", () => {
    const { call } = seed();
    const editor = {
      kind: "prefab" as const,
      name: "editor",
      props: {
        item: "i1",
        activity: "a",
        context: "lesson",
        hints: HINTS,
        prompt: "fix the off-by-one",
        shape: "fix_this",
        source: "for (let i=0;i<=n;i++){}",
        language: "js",
      },
    };
    // The code exercise mounts with NO prior encoding (it is an encoding-then-practice shape, not a
    // bare cold quiz) — never refused by the gate.
    ok(call("mount", { handle: "ed", artifact: editor, concept: "c1" }));
    // And it RECORDED an encoding moment, so a quiz on the same Concept is now retrieval practice.
    ok(call("mount", { handle: "q", artifact: quiz("i1"), concept: "c1" }));
  });

  test("a quiz whose Item was never proposed names no resolvable Concept and is NOT gated (mechanics mount)", () => {
    const { call } = seed();
    // `unproposed` has no item_concepts rows → resolves to no Concept → ungated.
    ok(call("mount", { handle: "q", artifact: quiz("unproposed") }));
  });

  test("a WARM Concept (prior mastery) is exempt — a retrieval-first quiz mounts with no encoding this session", () => {
    const { call } = seed();
    // The Concept was learned + graded before: ratify, schedule, and record a graded attempt so c1
    // carries FSRS-derived mastery. The gate targets COLD never-seen Concepts only (audit §2c); a
    // warm/decay Concept is the prompt-endorsed retrieval-first path, not premature retrieval — it
    // must NOT be refused even with no encoding moment this session.
    ok(call("ratify", { item: "i1", verdict: "kept" }));
    ok(call("schedule", { item: "i1" }));
    ok(
      call("record", {
        signal: {
          kind: "attempted",
          item: "i1",
          activity: "a",
          response: "a",
          outcome: { adapter: "deterministic", correct: true },
          hintsUsed: 0,
          context: "lesson",
        },
        session: "ebt",
      }),
    );
    ok(call("mount", { handle: "q", artifact: quiz("i1"), concept: "c1" }));
  });
});

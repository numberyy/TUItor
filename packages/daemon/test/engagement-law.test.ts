import { describe, expect, test } from "bun:test";
import type { DispatchResponse, Scene } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { req } from "./helpers";

// S2 engagement law (ADR-0005 extended): predict-then-reveal is a PRECONDITION of mounting a teaching
// scene, not a prompt habit. A scene whose `reveal:true` step is not guarded by a prior prediction gate
// is a WATCHED reveal (the weakest teaching mode) and is Refused at mount. Display scenes (no reveal
// step) and properly-gated reveals pass untouched — the rule bites exactly the un-predicted reveal.

function seed() {
  const d = new Dispatch(openDb(":memory:"));
  const S = "eng";
  let t = 1000;
  const call = (m: string, p: unknown) => d.handle(req(m, p, t++, `c${t}`, S));
  call("openTrack", { id: "trk", topic: "Rust", session: S });
  call("openSession", { id: S, track: "trk" });
  return { call };
}

function outcome(r: DispatchResponse): "ok" | "refusal" | "error" {
  return r.result.outcome;
}

const text = (s: string) => ({ type: "text" as const, id: "t", spans: [{ text: s }] });

describe("engagement law — a reveal step must be gated by a prior prediction", () => {
  test("a reveal step with NO preceding gate is Refused at mount", () => {
    const { call } = seed();
    const scene: Scene = {
      version: 1,
      root: text("intro"),
      steps: [
        { name: "setup", patch: [{ op: "replace", path: "/root/spans/0/text", value: "setup" }] },
        {
          name: "answer",
          reveal: true,
          patch: [{ op: "replace", path: "/root/spans/0/text", value: "the answer" }],
        },
      ],
    };
    const r = call("mount", { handle: "sc", artifact: { kind: "scene", scene } });
    expect(outcome(r)).toBe("refusal");
    if (r.result.outcome === "refusal") {
      expect(r.result.refusal.reason).toContain("watched reveal");
    }
  });

  test("a reveal step guarded by a PRIOR gate step mounts", () => {
    const { call } = seed();
    const scene: Scene = {
      version: 1,
      root: text("intro"),
      steps: [
        { name: "predict", patch: [], gate: { item: "gate-i1" } },
        {
          name: "answer",
          reveal: true,
          patch: [{ op: "replace", path: "/root/spans/0/text", value: "the answer" }],
        },
      ],
    };
    expect(outcome(call("mount", { handle: "sc", artifact: { kind: "scene", scene } }))).toBe("ok");
  });

  test("a gate ON the reveal step itself is Refused (advanceStep cannot enforce it)", () => {
    // A gate co-located on the reveal step is NOT enforceable: advanceStep checks gates with
    // `from <= g < to`, so landing ON the reveal step (advanceStep to=r) only fires gates at indices
    // < r — a gate AT r never runs (it would only fire on a later advance past r). Accepting such a
    // scene at mount would green-light a watched reveal the protocol cannot gate, so the precondition
    // Refuses it: the gate must be on a STRICTLY EARLIER step.
    const { call } = seed();
    const scene: Scene = {
      version: 1,
      root: text("intro"),
      steps: [
        {
          name: "answer",
          reveal: true,
          gate: { item: "gate-i1" },
          patch: [{ op: "replace", path: "/root/spans/0/text", value: "the answer" }],
        },
      ],
    };
    const r = call("mount", { handle: "sc", artifact: { kind: "scene", scene } });
    expect(outcome(r)).toBe("refusal");
    if (r.result.outcome === "refusal") {
      expect(r.result.refusal.reason).toContain("watched reveal");
    }
  });

  test("the PRIOR gate is actually enforced: advancing ONTO the reveal step is Refused without an attempt", () => {
    // The mount precondition only guarantees something advanceStep can enforce. Prove the end-to-end
    // promise: mount a prior-gated scene, then drive advanceStep onto the reveal step (index 1). The
    // gate at index 0 is crossed (from=-1 <= 0 < to=1) and Refuses, because no attempt landed — the
    // reveal patch never applies, so the answer is never shown unpredicted.
    const { call } = seed();
    const scene: Scene = {
      version: 1,
      root: text("intro"),
      steps: [
        { name: "predict", patch: [], gate: { item: "gate-i1" } },
        {
          name: "answer",
          reveal: true,
          patch: [{ op: "replace", path: "/root/spans/0/text", value: "the answer" }],
        },
      ],
    };
    expect(outcome(call("mount", { handle: "sc", artifact: { kind: "scene", scene } }))).toBe("ok");
    const adv = call("advanceStep", { handle: "sc", to: 1 });
    expect(outcome(adv)).toBe("refusal");
    if (adv.result.outcome === "refusal") {
      expect(adv.result.refusal.reason).toContain("attempt");
    }
  });

  test("a plain DISPLAY scene (no reveal step) is unaffected", () => {
    const { call } = seed();
    const scene: Scene = {
      version: 1,
      root: text("intro"),
      steps: [
        { name: "s0", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s0" }] },
        { name: "s1", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s1" }] },
      ],
    };
    expect(outcome(call("mount", { handle: "sc", artifact: { kind: "scene", scene } }))).toBe("ok");
  });

  test("a stepless scene mounts (the law only governs reveal steps)", () => {
    const { call } = seed();
    const scene: Scene = { version: 1, root: text("just a picture") };
    expect(outcome(call("mount", { handle: "sc", artifact: { kind: "scene", scene } }))).toBe("ok");
  });

  test("an ungated reveal embedded in an animation-transport prefab is Refused (the law reaches inside)", () => {
    // The watched-reveal precondition must reach INTO a Scene wrapped in a scene-embedding prefab —
    // animation-transport carries a full Scene with steps the learner pages through, so a `reveal`
    // step inside it is exactly the case the law governs. MountArtifact validates prefab props as an
    // opaque record, so without the embedded-scene gate this would slip past entirely.
    const { call } = seed();
    const scene: Scene = {
      version: 1,
      root: text("intro"),
      steps: [
        { name: "setup", patch: [{ op: "replace", path: "/root/spans/0/text", value: "setup" }] },
        {
          name: "answer",
          reveal: true,
          patch: [{ op: "replace", path: "/root/spans/0/text", value: "the answer" }],
        },
      ],
    };
    const r = call("mount", {
      handle: "anim",
      artifact: {
        kind: "prefab",
        name: "animation-transport",
        props: { version: 1, scene },
      },
    });
    expect(outcome(r)).toBe("refusal");
    if (r.result.outcome === "refusal") {
      expect(r.result.refusal.reason).toContain("watched reveal");
    }
  });

  test("a properly prior-gated reveal embedded in animation-transport mounts", () => {
    const { call } = seed();
    const scene: Scene = {
      version: 1,
      root: text("intro"),
      steps: [
        { name: "predict", patch: [], gate: { item: "gate-i1" } },
        {
          name: "answer",
          reveal: true,
          patch: [{ op: "replace", path: "/root/spans/0/text", value: "the answer" }],
        },
      ],
    };
    const r = call("mount", {
      handle: "anim",
      artifact: {
        kind: "prefab",
        name: "animation-transport",
        props: { version: 1, scene },
      },
    });
    expect(outcome(r)).toBe("ok");
  });

  test("an ungated reveal wrapped in the `scene` PREFAB is Refused (the law is shape-independent)", () => {
    // The `scene` prefab wraps a full Scene too, but its props are an opaque record on MountArtifact —
    // so without reaching INTO it the engagement law would skip it entirely (it has kind:"prefab", not
    // kind:"scene"), and an agent could smuggle a watched reveal past the precondition by choosing the
    // prefab wrapper. The renderer's scene-prefab walks gates freely (no gate wired), so the learner
    // could step straight to the reveal. The daemon now runs the SAME precondition on the embedded Scene.
    const { call } = seed();
    const scene: Scene = {
      version: 1,
      root: text("intro"),
      steps: [
        { name: "setup", patch: [{ op: "replace", path: "/root/spans/0/text", value: "setup" }] },
        {
          name: "answer",
          reveal: true,
          patch: [{ op: "replace", path: "/root/spans/0/text", value: "the answer" }],
        },
      ],
    };
    const r = call("mount", {
      handle: "scp",
      artifact: { kind: "prefab", name: "scene", props: { scene } },
    });
    expect(outcome(r)).toBe("refusal");
    if (r.result.outcome === "refusal") {
      expect(r.result.refusal.reason).toContain("watched reveal");
    }
  });

  test("a still-frame `scene` prefab (no reveal) mounts — the law only bites un-predicted reveals", () => {
    const { call } = seed();
    const scene: Scene = { version: 1, root: text("a timeline") };
    const r = call("mount", {
      handle: "scp",
      artifact: { kind: "prefab", name: "scene", props: { scene } },
    });
    expect(outcome(r)).toBe("ok");
  });
});

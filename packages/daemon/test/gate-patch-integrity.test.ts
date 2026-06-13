import { describe, expect, test } from "bun:test";
import type { Scene } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// A gate step is predict-then-reveal enforced in protocol (ADR-0005): advanceStep refuses to
// cross a gate without a recorded attempt on its Item. The scene tree is patchable, so the gate
// program (`/steps`) must NOT be editable through `patch` — otherwise a client could remove a
// gate or repoint it at an already-attempted Item and walk past with no attempt. canvas.patch
// scopes every op to `/root`; these tests assert the two bypasses are refused and the gate holds.
function gatedScene(): Scene {
  return {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "intro" }] },
    steps: [
      { name: "s0", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s0" }] },
      { name: "predict-1", patch: [], gate: { item: "g1" } },
      { name: "s2", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s2" }] },
    ],
  };
}

function setup(items: string[]) {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  const S = "gs";
  let t = 1000;
  const call = (m: string, p: unknown) => d.handle(req(m, p, t++, `c${t}`, S));
  call("openTrack", { id: "trk", topic: "Rust", session: S });
  call("openSession", { id: S, track: "trk" });
  call("upsertConcept", { id: "c", label: "B", track: "trk", prereqs: [], session: S });
  call("openActivity", { id: "a", session: S, kind: "lesson" });
  for (const id of items) {
    call("propose", {
      proposal: {
        id,
        graderType: "deterministic",
        prompt: "p",
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["c"],
        activityId: "a",
      },
      session: S,
    });
  }
  call("mount", { handle: "sc", artifact: { kind: "scene", scene: gatedScene() } });
  return { d, call, S };
}

const attempt = (item: string) => ({
  kind: "attempted" as const,
  item,
  activity: "a",
  response: "a",
  outcome: { adapter: "deterministic" as const, correct: true },
  hintsUsed: 0,
  context: "gate" as const,
});

describe("gate steps are not editable through patch", () => {
  test("a patch that removes a gate is refused; the gate still blocks advanceStep", () => {
    const { call } = setup(["g1"]);
    call("advanceStep", { handle: "sc", to: 1 });
    expect(call("advanceStep", { handle: "sc", to: 2 }).result.outcome).toBe("refusal");

    const patched = call("patch", {
      handle: "sc",
      patch: [{ op: "remove", path: "/steps/1/gate" }],
    });
    expect(patched.result.outcome).toBe("refusal");

    expect(call("advanceStep", { handle: "sc", to: 2 }).result.outcome).toBe("refusal");
  });

  test("a patch that repoints a gate to an already-attempted item is refused", () => {
    const { call } = setup(["g1", "g2"]);
    call("record", { signal: attempt("g2"), session: "gs" });
    call("advanceStep", { handle: "sc", to: 1 });
    expect(call("advanceStep", { handle: "sc", to: 2 }).result.outcome).toBe("refusal");

    const patched = call("patch", {
      handle: "sc",
      patch: [{ op: "replace", path: "/steps/1/gate/item", value: "g2" }],
    });
    expect(patched.result.outcome).toBe("refusal");

    expect(call("advanceStep", { handle: "sc", to: 2 }).result.outcome).toBe("refusal");
  });

  test("a patch within /root still applies, and the gate crosses after a real attempt on its item", () => {
    const { call } = setup(["g1"]);
    expect(
      call("patch", {
        handle: "sc",
        patch: [{ op: "replace", path: "/root/spans/0/text", value: "edited" }],
      }).result.outcome,
    ).toBe("ok");
    call("advanceStep", { handle: "sc", to: 1 });
    expect(call("advanceStep", { handle: "sc", to: 2 }).result.outcome).toBe("refusal");
    call("record", { signal: attempt("g1"), session: "gs" });
    const crossed = call("advanceStep", { handle: "sc", to: 2 });
    expect(crossed.result.outcome).toBe("ok");
    expect((crossed.result as { value: { step: number } }).value.step).toBe(2);
  });
});

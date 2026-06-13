import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import type { Refusal, Scene } from "@tuitor/schemas";
import { LocalDispatchClient } from "../src/client";
import type { SceneGate, SceneRenderable } from "../src/scene";
import { Shell } from "../src/shell";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

// Live gated-Scene mount THROUGH the shell (v0.2 gate-no-live-mount): the only live Scene-mount
// path is Shell.mountScene, which wires a SceneGate so every forward advance round-trips through
// Dispatch advanceStep — the daemon enforces the gate, the renderer cannot fold past it. These
// tests close the hole the review found: there was no live path that mounted a gated Scene, so the
// exit criterion (a gate enforced in the running app) was unreachable. No tokens, no socket.

const HINTS = [
  { level: 1, text: "first" },
  { level: 2, text: "second" },
  { level: 3, text: "third" },
];

function gatedScene(): Scene {
  return {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "ownership intro" }] },
    steps: [
      { name: "move", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s moves" }] },
      { name: "predict", patch: [], gate: { item: "predict-i" } },
      {
        name: "reveal",
        patch: [{ op: "replace", path: "/root/spans/0/text", value: "use after move" }],
      },
    ],
  };
}

// Seed a live Dispatch with the gate Item proposed and the gated Scene mounted under handle `sc`.
function seed(): { dispatch: Dispatch; client: LocalDispatchClient; gate: SceneGate } {
  const dispatch = new Dispatch(openDb(":memory:"));
  let now = 7_000_000;
  const clock = () => (now += 1000);
  const drive = (method: string, params: unknown) =>
    dispatch.handle({
      protocolVersion: 1,
      callId: `seed-${now}`,
      caller: "agent",
      method,
      params,
      context: { nowMs: clock(), session: "gate-sess" },
    });
  drive("openTrack", { id: "gate-trk", topic: "Rust", session: "gate-sess" });
  drive("openSession", { id: "gate-sess", track: "gate-trk" });
  drive("upsertConcept", {
    id: "gate-c1",
    label: "Move",
    track: "gate-trk",
    prereqs: [],
    session: "gate-sess",
  });
  drive("openActivity", { id: "gate-a1", session: "gate-sess", kind: "lesson" });
  drive("propose", {
    proposal: {
      id: "predict-i",
      graderType: "deterministic",
      prompt: "After `let t = s;`, using `s` is…?",
      body: { format: "mcq", options: ["fine", "a use-after-move error"], answerIndex: 1 },
      hints: HINTS,
      artifactRef: { artifact: "prefab", name: "quiz", props: {} },
      conceptLinks: ["gate-c1"],
      activityId: "gate-a1",
    },
    session: "gate-sess",
  });
  drive("mount", { handle: "sc", artifact: { kind: "scene", scene: gatedScene() } });
  const client = new LocalDispatchClient(dispatch, "gate-sess", clock);
  return { dispatch, client, gate: { client, handle: "sc", activity: "gate-a1" } };
}

function gateRefusal(item: string): Refusal {
  return {
    refused: "advanceStep",
    reason: `gate at step 1 requires an attempt on ${item}`,
    permitted: [{ method: "record", description: "attempt the gate Item first" }],
  };
}

describe("Shell.mountScene — live gated Scene through Dispatch", () => {
  test("the un-gated mount of a gated Scene is impossible from the live shell (throws)", async () => {
    const { renderer } = await setupRenderer(64, 18);
    try {
      const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
      // No SceneGate supplied for a Scene that carries a gate step: the live shell refuses to mount
      // it rather than silently fold past the gate (pedagogy-in-protocol; the renderer-local no-gate
      // path is for replay fixtures only, never the live shell).
      expect(() => shell.mountScene(gatedScene())).toThrow("must be mounted with a SceneGate");
    } finally {
      renderer.destroy();
    }
  });

  test("a forward advance past an unattempted gate routes through advanceStep and is Refused", async () => {
    // Mock DispatchClient that records every call and answers advanceStep with the daemon's gate
    // Refusal — proving the forward move round-trips through Dispatch (not a renderer-local fold).
    const client = new ScriptedClient([
      // Onto the gate step (to:1) is permitted — no gate crossed; PAST it (to:2) crosses the
      // unattempted gate and the daemon Refuses. The script mirrors that per-target verdict so the
      // test proves the renderer obeys the daemon's answer, never its own fold.
      {
        method: "advanceStep",
        when: (p) => p.to === 2,
        reply: { refusal: gateRefusal("predict-i") },
      },
      { method: "advanceStep", reply: { ok: null } },
      // itemState answers the affordance fetch with no Item (the affordance content is not under
      // test here; the round-trip + non-crossing is). null → no affordance mounted.
      { method: "itemState", reply: { ok: null } },
    ]);
    const { renderer, renderOnce } = await setupRenderer(64, 18);
    try {
      const shell = new Shell(renderer, client, { mode: "alternate-screen" });
      const { renderable } = shell.mountScene(gatedScene(), {
        client,
        handle: "sc",
        activity: "gate-a1",
      });
      const node = renderable as SceneRenderable;
      await renderOnce();
      await node.advanceTo(1); // onto the gate step — permitted (no gate crossed)
      await settle();
      expect(node.step).toBe(1);
      await node.advanceTo(2); // PAST the gate — Refused server-side, step stays put
      await settle();
      expect(node.step).toBe(1);
      // The forward advance went through Dispatch advanceStep with the right handle/target.
      const adv = client.last("advanceStep");
      expect(adv?.params).toMatchObject({ handle: "sc", to: 2 });
      expect(client.count("advanceStep")).toBeGreaterThanOrEqual(1);
    } finally {
      renderer.destroy();
    }
  });

  test("through the real daemon: the gate locks before an attempt and crosses after one", async () => {
    const { dispatch, gate } = seed();
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(64, 18);
    try {
      const shell = new Shell(renderer, gate.client, { mode: "alternate-screen" });
      const { renderable } = shell.mountScene(gatedScene(), gate);
      const node = renderable as SceneRenderable;
      await renderOnce();
      await node.advanceTo(1);
      await renderOnce();

      // Cross with no attempt: the daemon Refuses, the step stays at 1, the affordance mounts.
      await node.advanceTo(2);
      await settle();
      await renderOnce();
      expect(node.step).toBe(1);
      const locked = captureCharFrame();
      expect(locked).toContain("use-after-move"); // the gate Item's options are on screen
      expect(locked).toMatchSnapshot();

      // Record the attempt directly through Dispatch (the affordance quiz would submit the same
      // Signal); now the daemon permits the cross.
      dispatch.handle({
        protocolVersion: 1,
        callId: "att",
        caller: "renderer",
        method: "record",
        params: {
          signal: {
            kind: "attempted",
            item: "predict-i",
            activity: "gate-a1",
            response: "a use-after-move error",
            outcome: { adapter: "deterministic", correct: true },
            hintsUsed: 0,
            context: "gate",
          },
          session: "gate-sess",
        },
        context: { nowMs: 7_900_000, session: "gate-sess" },
      });

      await node.advanceTo(2);
      await settle();
      await renderOnce();
      expect(node.step).toBe(2); // crossed
      const crossed = captureCharFrame();
      expect(crossed).toContain("use after move"); // the post-gate folded content
      expect(crossed).toMatchSnapshot();
    } finally {
      renderer.destroy();
    }
  });

  test("an ungated stepped Scene mounts live without a SceneGate (no gate to enforce)", async () => {
    const { renderer, renderOnce } = await setupRenderer(64, 18);
    try {
      const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
      const plain: Scene = {
        version: 1,
        root: { type: "text", id: "t", spans: [{ text: "a" }] },
        steps: [{ name: "s0", patch: [{ op: "replace", path: "/root/spans/0/text", value: "b" }] }],
      };
      // No gate steps → a SceneGate is not required; the live mount is allowed.
      expect(() => shell.mountScene(plain)).not.toThrow();
      await renderOnce();
    } finally {
      renderer.destroy();
    }
  });
});

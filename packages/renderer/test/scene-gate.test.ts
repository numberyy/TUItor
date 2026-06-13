import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import type { Scene } from "@tuitor/schemas";
import { LocalDispatchClient } from "../src/client";
import { type SceneGate, SceneRenderable } from "../src/scene";
import { setupRenderer } from "./helpers";

// Gate-step affordance through the real seam (v0.2 step 2): a SceneRenderable wired to a live
// Canvas round-trips its advances through Dispatch (the daemon is authoritative over step
// position). A forward advance past an unattempted gate is Refused server-side, and the renderer
// mounts the linked Item's attempt widget as the gate affordance. After the attempt lands, the
// advance is permitted and the walkthrough crosses the gate. No tokens, no socket, injected clock.

const HINTS = [
  { level: 1, text: "first" },
  { level: 2, text: "second" },
  { level: 3, text: "third" },
];

// A two-step walkthrough whose step 1 gates on `predict-i`.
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

// Seed a session with a PROPOSED gate Item (never ratified — proposed-Item gate path) and the
// gated Scene mounted under handle `sc`. Returns the live Dispatch and an injected clock.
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

async function settle(): Promise<void> {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

describe("gate affordance round-trips through Dispatch (golden frames)", () => {
  test("advancing onto the gate step is fine; advancing PAST it mounts the locked affordance", async () => {
    const { gate } = seed();
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(64, 18);
    try {
      const node = new SceneRenderable(renderer, gatedScene(), gate);
      renderer.root.add(node);
      await renderOnce();

      // -1 -> 0 (no gate crossed): folds, no affordance.
      await node.advanceTo(0);
      await renderOnce();
      expect(node.step).toBe(0);

      // 0 -> 1 lands ON the gate step (the gate guards advancing PAST it), so this is permitted.
      await node.advanceTo(1);
      await renderOnce();
      expect(node.step).toBe(1);

      // 1 -> 2 crosses the gate with no attempt: Refused server-side, the affordance mounts and
      // the step stays at 1. This is the LOCKED golden frame — the predict-quiz prompt is shown.
      await node.advanceTo(2);
      await settle();
      await renderOnce();
      expect(node.step).toBe(1);
      const locked = captureCharFrame();
      expect(locked).toContain("use-after-move"); // the gate Item's options are on screen
      expect(locked).toMatchSnapshot();
    } finally {
      renderer.destroy();
    }
  });

  test("after an attempt on the gate Item, advancing past the gate is permitted (after-attempt frame)", async () => {
    const { dispatch, gate } = seed();
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(64, 18);
    try {
      const node = new SceneRenderable(renderer, gatedScene(), gate);
      renderer.root.add(node);
      await renderOnce();
      await node.advanceTo(1);
      await renderOnce();

      // Record the attempt directly through Dispatch (the quiz affordance would submit the same
      // Signal; here we assert the gate-cross behavior independently of key plumbing).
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

  test("the affordance's attempt unlocks the gate end-to-end (submit through the quiz prefab)", async () => {
    const { gate } = seed();
    const { renderer, renderOnce, mockInput } = await setupRenderer(64, 18);
    try {
      const node = new SceneRenderable(renderer, gatedScene(), gate);
      renderer.root.add(node);
      await renderOnce();
      await node.advanceTo(1);
      await renderOnce();
      // Hit the gate: the predict quiz mounts and takes focus.
      await node.advanceTo(2);
      await settle();
      await renderOnce();
      expect(node.step).toBe(1);

      // Drive the mounted quiz (it has focus): pick the correct option and submit. The quiz
      // submits an `attempted` Signal with context 'gate' through Dispatch (reuse, not duplicate).
      mockInput.pressArrow("down"); // select "a use-after-move error"
      mockInput.pressEnter(); // submit the attempt
      await settle();

      // Now the attempt is on record; advancing crosses the gate.
      await node.advanceTo(2);
      await settle();
      await renderOnce();
      expect(node.step).toBe(2);
    } finally {
      renderer.destroy();
    }
  });

  test("backward navigation across the gate is always permitted (no attempt needed)", async () => {
    const { gate } = seed();
    const { renderer, renderOnce } = await setupRenderer(64, 18);
    try {
      const node = new SceneRenderable(renderer, gatedScene(), gate);
      renderer.root.add(node);
      await renderOnce();
      await node.advanceTo(1);
      await renderOnce();
      // Rewind to base across the (unattempted) gate — allowed, instant, no Dispatch refusal.
      await node.advanceTo(-1);
      await settle();
      expect(node.step).toBe(-1);
    } finally {
      renderer.destroy();
    }
  });

  test("full gated-walkthrough playback: base → s0 → gate(locked) → attempt → cross → reveal", async () => {
    // The whole walkthrough as a frame sequence through the real seam — the gated analogue of the
    // scene-steps playback fixture. Each step's frame is pinned; a flap is a nondeterminism bug.
    const { dispatch, gate } = seed();
    const { renderer, renderOnce, captureCharFrame, mockInput } = await setupRenderer(64, 20);
    try {
      const node = new SceneRenderable(renderer, gatedScene(), gate);
      renderer.root.add(node);
      await renderOnce();
      const frames: string[] = [];
      const snap = async () => {
        await renderOnce();
        frames.push(captureCharFrame());
      };
      await snap(); // base (-1)
      await node.advanceTo(0);
      await snap(); // s0 folded
      await node.advanceTo(1);
      await snap(); // onto the gate step (permitted)
      await node.advanceTo(2);
      await settle();
      await snap(); // gate LOCKED — predict affordance shown
      // Attempt through the affordance, then cross.
      mockInput.pressArrow("down");
      mockInput.pressEnter();
      await settle();
      await node.advanceTo(2);
      await settle();
      await snap(); // crossed — reveal folded
      expect(node.step).toBe(2);
      expect(frames.join("\n--- step ---\n")).toMatchSnapshot();
      void dispatch;
    } finally {
      renderer.destroy();
    }
  });

  test("a non-gated SceneRenderable (no client) walks every step freely, gates included", async () => {
    const { renderer, renderOnce } = await setupRenderer(64, 18);
    try {
      // No gate config — the deterministic-replay path. next() folds instantly through the gate.
      const node = new SceneRenderable(renderer, gatedScene());
      renderer.root.add(node);
      await renderOnce();
      node.next();
      node.next();
      node.next();
      await settle();
      expect(node.step).toBe(2); // walked past the gate, renderer-local, no daemon
    } finally {
      renderer.destroy();
    }
  });
});

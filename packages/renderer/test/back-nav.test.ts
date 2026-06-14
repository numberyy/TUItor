import { describe, expect, test } from "bun:test";
import type { BoxRenderable, KeyEvent } from "@opentui/core";
import { Dispatch, openDb } from "@tuitor/daemon";
import type { CanvasOp, OverviewMapProps, Scene } from "@tuitor/schemas";
import { LocalDispatchClient } from "../src/client";
import { LiveDriver } from "../src/livedriver";
import { overviewMapPrefab } from "../src/prefabs/overview-map";
import { type SceneGate, SceneRenderable } from "../src/scene";
import { Shell } from "../src/shell";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

// G13 / slice I3 — back-navigation, the felt-stuck "can't go back" gap. Two levels:
//  (1) WITHIN a scene: a live gated walkthrough already folds back without re-gating (a passed step's
//      gate was already satisfied); this proves the learner-facing "[←] back" cue makes that reachable
//      AND that prev() across a gate never refuses.
//  (2) ACROSS the lesson: the persistent overview-map becomes the revisit surface — a cursor over the
//      plan checklist, [enter] re-opening a prior Concept (which wakes the agent to re-teach it).
// No tokens, no socket, injected clock — golden frames + the wake assertion.

function key(name: string, mods: Partial<KeyEvent> = {}): KeyEvent {
  return { name, ctrl: false, meta: false, shift: false, ...mods } as KeyEvent;
}

const HINTS = [
  { level: 1, text: "first" },
  { level: 2, text: "second" },
  { level: 3, text: "third" },
];

// A two-step walkthrough whose step 1 gates on `predict-i` (the scene-gate fixture shape).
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

async function settleRoundTrip(): Promise<void> {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

describe("G13 level 1 — within-scene back navigation (the [←] back cue + round-trip)", () => {
  test("the back cue appears only once a step is reached (base has no back)", async () => {
    const { gate } = seed();
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(64, 18);
    try {
      const node = new SceneRenderable(renderer, gatedScene(), gate);
      renderer.root.add(node);
      await renderOnce();
      // At base (-1) there is nowhere to go back to — the cue offers only forward + the tutor.
      const base = captureCharFrame();
      expect(base).toContain("[n]/→ next");
      expect(base).toContain("[tab] message tutor");
      expect(base).not.toContain("[←]/p back");

      // After advancing onto step 0, going back becomes possible — the cue now offers it.
      await node.advanceTo(0);
      await renderOnce();
      const onStep = captureCharFrame();
      expect(onStep).toContain("[←]/p back");
      expect(onStep).toContain("[tab] message tutor");
    } finally {
      renderer.destroy();
    }
  });

  test("[←]/p folds back across an already-passed gate with no re-gate (no refusal)", async () => {
    const { gate } = seed();
    const { renderer, renderOnce } = await setupRenderer(64, 18);
    try {
      const node = new SceneRenderable(renderer, gatedScene(), gate);
      renderer.root.add(node);
      await renderOnce();
      // Walk forward onto the gate step (permitted — the gate guards advancing PAST it).
      await node.advanceTo(0);
      await node.advanceTo(1);
      await settleRoundTrip();
      expect(node.step).toBe(1);
      // Press [←] (the prev key): folds back to step 0 instantly, syncing the daemon, never refused.
      node.onKeyDown?.(key("left"));
      await settleRoundTrip();
      expect(node.step).toBe(0);
      // And [p] continues back to base — going back is always safe across a passed gate.
      node.onKeyDown?.(key("p"));
      await settleRoundTrip();
      expect(node.step).toBe(-1);
    } finally {
      renderer.destroy();
    }
  });
});

const MAP: OverviewMapProps = {
  version: 1,
  title: "course",
  nodes: [
    { id: "a", label: "Intro" },
    { id: "b", label: "Core" },
    { id: "c", label: "Advanced" },
  ],
  edges: [
    { from: "a", to: "b" },
    { from: "b", to: "c" },
  ],
  youAreHere: "c",
  plan: [
    { concept: "c-a", label: "Intro", status: "done" },
    { concept: "c-b", label: "Core", status: "done" },
    { concept: "c-c", label: "Advanced", status: "in_progress" },
  ],
};

describe("G13 level 2 — overview-map as the revisit surface", () => {
  test("with onRevisit wired the map shows the revisit cue + message-tutor affordance", async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(80, 18);
    try {
      const root = overviewMapPrefab.mount({
        ctx: renderer,
        props: MAP,
        client: new ScriptedClient(),
        onRevisit: () => {},
      });
      renderer.root.add(root);
      await renderOnce();
      const frame = captureCharFrame();
      expect(frame).toContain("[↑↓] pick concept   [enter] revisit");
      expect(frame).toContain("[tab] message tutor");
    } finally {
      renderer.destroy();
    }
  });

  test("a display-only mount (no onRevisit) stays cue-free, exactly as before", async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(80, 18);
    try {
      const root = overviewMapPrefab.mount({
        ctx: renderer,
        props: MAP,
        client: new ScriptedClient(),
      });
      renderer.root.add(root);
      await renderOnce();
      const frame = captureCharFrame();
      expect(frame).not.toContain("[enter] revisit");
      expect(frame).not.toContain("message tutor");
      // The plan and map still render — display-only, never blank.
      expect(frame).toContain("Advanced");
    } finally {
      renderer.destroy();
    }
  });

  test("[↑↓] moves the cursor and [enter] revisits the selected prior Concept", async () => {
    const { renderer, renderOnce } = await setupRenderer(80, 18);
    const picked: string[] = [];
    try {
      const root = overviewMapPrefab.mount({
        ctx: renderer,
        props: MAP,
        client: new ScriptedClient(),
        onRevisit: (concept) => picked.push(concept),
      });
      renderer.root.add(root);
      await renderOnce();
      // Cursor starts on the first plan row; [enter] revisits it.
      root.onKeyDown?.(key("return"));
      expect(picked).toEqual(["c-a"]);
      // Move down twice (wrapping is fine) and revisit the third row.
      root.onKeyDown?.(key("down"));
      root.onKeyDown?.(key("down"));
      root.onKeyDown?.(key("return"));
      expect(picked).toEqual(["c-a", "c-c"]);
      // Up wraps back to the first row.
      root.onKeyDown?.(key("up"));
      root.onKeyDown?.(key("return"));
      expect(picked).toEqual(["c-a", "c-c", "c-b"]);
    } finally {
      renderer.destroy();
    }
  });

  test("the live revisit map is reachable as the Tab target (driver.active), without clobbering a lesson widget", async () => {
    const setup = await setupRenderer(64, 18);
    const client = new ScriptedClient();
    const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
    const driver = new LiveDriver(shell, client, "a1", undefined, () => 0);
    try {
      // A live revisit map (onRevisit wired via the overview-map name + a non-empty plan) becomes the
      // Tab target the host's Tab cycle reaches (live.ts cycles footer ↔ driver.active()).
      driver.apply({
        type: "mount",
        handle: "ov1",
        artifact: { kind: "prefab", name: "overview-map", props: MAP },
        placement: "pinned",
      });
      await setup.renderOnce();
      const map = shell.footer.getChildren()[0] as BoxRenderable;
      expect(driver.active()).toBe(map); // a real keyboard learner can Tab to it

      // A lesson quiz mounting next WINS the Tab target (the map never steals focus from a live widget).
      driver.apply({
        type: "mount",
        handle: "q1",
        artifact: {
          kind: "prefab",
          name: "quiz",
          props: {
            item: "i1",
            activity: "a1",
            context: "lesson",
            hints: HINTS,
            prompt: "pick",
            mode: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
          },
        },
        placement: "flow",
      });
      await setup.renderOnce();
      expect(driver.active()?.id).not.toBe(map.id); // the lesson widget is the Tab target now

      // The quiz unmounts (lesson moves on) — the revisit map is the Tab target again (fallback), so a
      // learner can always Tab to the map to go back across the lesson.
      driver.apply({ type: "unmount", handle: "q1" });
      expect(driver.active()?.id).toBe(map.id);
    } finally {
      shell.destroy();
      setup.renderer.destroy();
    }
  });

  test("the live driver wakes the agent on a revisit, naming the picked Concept", async () => {
    const setup = await setupRenderer(64, 18);
    const client = new ScriptedClient();
    const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
    let now = 0;
    const driver = new LiveDriver(shell, client, "a1", undefined, () => (now += 1000));
    try {
      const op: CanvasOp = {
        type: "mount",
        handle: "ov1",
        artifact: { kind: "prefab", name: "overview-map", props: MAP },
        placement: "pinned",
      };
      driver.apply(op);
      await setup.renderOnce();
      // The overview-map mounts to the footer (pinned). Drive it: pick the second row and revisit.
      const map = shell.footer.getChildren()[0] as BoxRenderable;
      expect(map).toBeDefined();
      map.onKeyDown?.(key("down"));
      map.onKeyDown?.(key("return"));
      await settle();
      const wakes = client.calls.filter(
        (c) =>
          c.method === "emitEvent" &&
          (c.params.event as { kind?: string })?.kind === "learner_message",
      );
      expect(wakes).toHaveLength(1);
      const event = wakes[0]?.params.event as { text: string; atMs: number };
      expect(event.text).toContain("c-b"); // the selected Concept id is named in the wake
      expect(event.atMs).toBe(1000); // stamped from the driver clock
    } finally {
      shell.destroy();
      setup.renderer.destroy();
    }
  });
});

import { expect, test } from "bun:test";
import type { Scene } from "@tuitor/schemas";
import { quizPrefab } from "../src/prefabs/quiz";
import { mountScene, SceneRenderable } from "../src/scene";
import { ScriptedClient, setupRenderer } from "./helpers";

// Warm resume restores a half-answered quiz including its selection state (ADR-0013; roadmap 01
// exit criterion 4). The daemon's Canvas snapshot carries handle + placement; the per-Prefab
// in-progress selection rides the re-mount the warm-resume flow issues, via props.restore. These
// tests mount the quiz directly so they can read the restored selection off the renderable — the
// thing the criterion is about. No real terminal, no daemon.

const HINTS = [
  { level: 1, text: "a" },
  { level: 2, text: "b" },
  { level: 3, text: "c" },
];

const MCQ = {
  item: "i1",
  activity: "a1",
  prompt: "Pass a String by value?",
  context: "lesson" as const,
  hints: HINTS,
  mode: { format: "mcq" as const, options: ["copied", "moved", "borrowed"], answerIndex: 1 },
};

async function mountQuiz(props: typeof MCQ & { restore?: { selected?: number; typed?: string } }) {
  const setup = await setupRenderer(80, 16);
  const renderable = quizPrefab.mount({
    ctx: setup.renderer,
    props,
    client: new ScriptedClient(),
  }) as unknown as { selected: number; typed: string };
  await setup.renderOnce();
  return { renderable, dispose: () => setup.renderer.destroy() };
}

test("a warm-restored MCQ quiz re-mounts with the selection the learner had", async () => {
  const { renderable, dispose } = await mountQuiz({ ...MCQ, restore: { selected: 2 } });
  expect(renderable.selected).toBe(2); // "borrowed" was highlighted when they walked away
  dispose();
});

test("a fresh mount (no restore) starts at the default selection", async () => {
  const { renderable, dispose } = await mountQuiz(MCQ);
  expect(renderable.selected).toBe(0);
  dispose();
});

test("a warm-restored short-answer quiz re-mounts with the half-typed text", async () => {
  const { renderable, dispose } = await mountQuiz({
    ...MCQ,
    mode: { format: "short" } as never,
    restore: { typed: "half a sente" },
  });
  expect(renderable.typed).toBe("half a sente");
  dispose();
});

test("an out-of-range restored selection is ignored, never a crash (stays at default)", async () => {
  const { renderable, dispose } = await mountQuiz({ ...MCQ, restore: { selected: 99 } });
  expect(renderable.selected).toBe(0);
  dispose();
});

// A stepped walkthrough Scene whose step 1 gates on an Item — the warm-resume step restore target.
const WALKTHROUGH: Scene = {
  version: 1,
  root: { type: "text", id: "t", spans: [{ text: "base" }] },
  steps: [
    { name: "s0", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s0" }] },
    { name: "predict", patch: [], gate: { item: "g1" } },
    { name: "s2", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s2" }] },
  ],
};

test("a warm-restored Scene re-mounts folded to its saved mid-walkthrough step (v0.2 gate steps)", async () => {
  const setup = await setupRenderer(60, 12);
  const node = new SceneRenderable(setup.renderer, WALKTHROUGH, undefined, 1) as SceneRenderable;
  setup.renderer.root.add(node);
  await setup.renderOnce();
  // Restored to step 1 directly — no advanceTo, no gate check (it was already reached).
  expect(node.step).toBe(1);
  setup.renderer.destroy();
});

test("an out-of-range restored step is ignored — the Scene re-mounts at base, never crashes", async () => {
  const setup = await setupRenderer(60, 12);
  const node = new SceneRenderable(setup.renderer, WALKTHROUGH, undefined, 99) as SceneRenderable;
  setup.renderer.root.add(node);
  await setup.renderOnce();
  expect(node.step).toBe(-1);
  setup.renderer.destroy();
});

test("mountScene threads the restore step through to the SceneRenderable", async () => {
  const setup = await setupRenderer(60, 12);
  const mounted = mountScene(setup.renderer, WALKTHROUGH, undefined, 2) as SceneRenderable;
  setup.renderer.root.add(mounted);
  await setup.renderOnce();
  expect(mounted.step).toBe(2);
  setup.renderer.destroy();
});

import { expect, test } from "bun:test";
import { quizPrefab } from "../src/prefabs/quiz";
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

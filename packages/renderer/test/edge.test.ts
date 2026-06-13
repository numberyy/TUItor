import { expect, test } from "bun:test";
import type { PrefabDef } from "../src/prefab";
import { flashcardPrefab } from "../src/prefabs/flashcard";
import { markdownPrefab } from "../src/prefabs/markdown";
import { quizPrefab } from "../src/prefabs/quiz";
import { mountInteractive, ScriptedClient, settle, setupRenderer } from "./helpers";

// Edge cases the step-5 mandate names explicitly, each with its own pinned frame or count.

const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];

async function frameOf<P>(
  def: PrefabDef<P>,
  props: P,
  width: number,
  height = 16,
): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, height);
  try {
    const root = def.mount({ ctx: renderer, props, client: new ScriptedClient() });
    renderer.root.add(root);
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

// --- unicode / CJK / emoji ---------------------------------------------------------------

test("markdown renders CJK and emoji deterministically", async () => {
  expect(
    await frameOf(
      markdownPrefab,
      { text: "# 所有権\n\nRust では値が **移動** します 🦀 — `borrow` で借用。" },
      40,
    ),
  ).toMatchSnapshot();
});

test("quiz renders CJK + emoji options deterministically", async () => {
  expect(
    await frameOf(
      quizPrefab,
      {
        item: "u1",
        activity: "a1",
        prompt: "次のうち正しいのは？ 🤔",
        context: "lesson" as const,
        hints: HINTS,
        mode: { format: "mcq" as const, options: ["コピー", "移動 🦀", "借用"], answerIndex: 1 },
      },
      40,
    ),
  ).toMatchSnapshot();
});

// --- overlong content (wrap pinned by a frame) -------------------------------------------

test("overlong markdown wraps within the surface width", async () => {
  const long = "word ".repeat(40).trim();
  expect(await frameOf(markdownPrefab, { text: long }, 40)).toMatchSnapshot();
});

test("overlong flashcard back wraps inside the card", async () => {
  expect(
    await frameOf(
      flashcardPrefab,
      {
        item: "o1",
        activity: "a1",
        front: "long?",
        back: "this is a deliberately overlong back face ".repeat(4).trim(),
        context: "lesson" as const,
        hints: HINTS,
      },
      40,
    ),
  ).toMatchSnapshot();
});

// --- option-count boundaries -------------------------------------------------------------

test("quiz with exactly two options (the schema minimum)", async () => {
  expect(
    await frameOf(
      quizPrefab,
      {
        item: "b1",
        activity: "a1",
        prompt: "True or false?",
        context: "lesson" as const,
        hints: HINTS,
        mode: { format: "mcq" as const, options: ["true", "false"], answerIndex: 0 },
      },
      40,
    ),
  ).toMatchSnapshot();
});

test("quiz with many options renders all of them", async () => {
  const options = Array.from({ length: 8 }, (_, i) => `option ${i + 1}`);
  expect(
    await frameOf(
      quizPrefab,
      {
        item: "m1",
        activity: "a1",
        prompt: "Pick one of many:",
        context: "lesson" as const,
        hints: HINTS,
        mode: { format: "mcq" as const, options, answerIndex: 7 },
      },
      40,
      18,
    ),
  ).toMatchSnapshot();
});

// --- rapid repeated keypresses emit exactly one call per logical action -------------------

const QUIZ = {
  item: "r1",
  activity: "a1",
  prompt: "Pass by value?",
  context: "lesson" as const,
  hints: HINTS,
  mode: { format: "mcq" as const, options: ["copied", "moved"], answerIndex: 1 },
};

test("rapid repeated Enter on a quiz emits exactly one attempt", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(quizPrefab, QUIZ, client);
  mockInput.pressEnter();
  mockInput.pressEnter();
  mockInput.pressEnter();
  await settle();
  dispose();
  expect(client.count("record")).toBe(1);
});

test("rapid repeated grade keys on a flashcard emit exactly one attempt", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(
    flashcardPrefab,
    {
      item: "r2",
      activity: "a1",
      front: "f",
      back: "b",
      context: "lesson" as const,
      hints: HINTS,
    },
    client,
  );
  mockInput.pressKey(" "); // flip
  mockInput.pressKey("3");
  mockInput.pressKey("3");
  mockInput.pressKey("4");
  await settle();
  dispose();
  expect(client.count("record")).toBe(1);
});

// --- malformed input at the seam refuses cleanly, never crashes ---------------------------

test("a quiz key handler ignores unmapped keys without emitting or crashing", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(quizPrefab, QUIZ, client);
  mockInput.pressKey("z");
  mockInput.pressKey("x");
  mockInput.pressArrow("left"); // no left/right handler on a single-column MCQ
  await settle();
  dispose();
  // Stray keys produce no Dispatch traffic at all.
  expect(client.calls.length).toBe(0);
});

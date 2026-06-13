import { expect, test } from "bun:test";
import type { PrefabDef } from "../src/prefab";
import { exitTicketPrefab } from "../src/prefabs/exitticket";
import { flashcardPrefab } from "../src/prefabs/flashcard";
import { markdownPrefab } from "../src/prefabs/markdown";
import { quizPrefab } from "../src/prefabs/quiz";
import { ratifyPrefab } from "../src/prefabs/ratify";
import { statusBarPrefab } from "../src/prefabs/statusbar";
import { ScriptedClient, setupRenderer } from "./helpers";

// Golden char frames for every Prefab at 40, 80, and 120 columns (roadmap 01 test surface;
// step-5 edge-case mandate). createTestRenderer + captureCharFrame are deterministic — no
// PTY, no real terminal — so these snapshots are stable. A snapshot that flaps is a
// nondeterminism bug to fix at the source, never an assert to loosen.

const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];

const WIDTHS = [40, 80, 120] as const;

async function frameOf<P>(def: PrefabDef<P>, props: P, width: number): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, 16);
  try {
    const root = def.mount({ ctx: renderer, props, client: new ScriptedClient() });
    renderer.root.add(root);
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

function goldenSuite<P>(name: string, def: PrefabDef<P>, props: P): void {
  for (const width of WIDTHS) {
    test(`golden ${name} @ ${width} cols`, async () => {
      expect(await frameOf(def, props, width)).toMatchSnapshot();
    });
  }
}

goldenSuite("markdown", markdownPrefab, {
  text: "# Move semantics\n\nIn Rust, **ownership** moves unless you `borrow`.\n\n- it is copied\n- it is *moved*",
});

goldenSuite("quiz-mcq", quizPrefab, {
  item: "i1",
  activity: "a1",
  prompt: "What happens when you pass a String by value?",
  context: "lesson" as const,
  hints: HINTS,
  mode: { format: "mcq" as const, options: ["copied", "moved", "borrowed"], answerIndex: 1 },
});

goldenSuite("quiz-short", quizPrefab, {
  item: "i2",
  activity: "a1",
  prompt: "Name the trait that makes a type copyable.",
  context: "lesson" as const,
  hints: HINTS,
  mode: { format: "short" as const },
});

goldenSuite("flashcard", flashcardPrefab, {
  item: "i3",
  activity: "a1",
  front: "What does `move` do to a binding?",
  back: "Invalidates the original; the value's ownership transfers.",
  context: "lesson" as const,
  hints: HINTS,
});

goldenSuite("ratify", ratifyPrefab, {
  item: "i4",
  prompt: "Keep this as a review card?",
  preview: "MCQ · What happens when you pass a String by value?",
});

goldenSuite("status-bar", statusBarPrefab, {
  mastery: [
    { concept: "move", mastery: 0.9 },
    { concept: "borrow", mastery: 0.4 },
    { concept: "lifetimes", mastery: undefined },
  ],
  reviewDebt: 7,
});

goldenSuite("exit-ticket", exitTicketPrefab, {
  session: "s1",
  items: [
    { item: "i1", prompt: "What does move do?" },
    { item: "i2", prompt: "When is a value copied?" },
  ],
});

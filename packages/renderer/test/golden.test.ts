import { expect, test } from "bun:test";
import type { PrefabDef } from "../src/prefab";
import { editorPrefab } from "../src/prefabs/editor";
import { exitTicketPrefab } from "../src/prefabs/exitticket";
import { flashcardPrefab } from "../src/prefabs/flashcard";
import { hintAffordance } from "../src/prefabs/hint";
import { markdownPrefab } from "../src/prefabs/markdown";
import { outputPrefab } from "../src/prefabs/output";
import { quizPrefab } from "../src/prefabs/quiz";
import { ratifyPrefab } from "../src/prefabs/ratify";
import { statusBarPrefab } from "../src/prefabs/statusbar";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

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

// A ratify card carrying struggle-seeded curriculum metadata (v0.2; doc 8): the inferred
// difficulty and misconception tags render so the learner SEES what the system inferred. This is
// curriculum context, never an FSRS grade.
goldenSuite("ratify-struggle", ratifyPrefab, {
  item: "i5",
  prompt: "Keep this as a review card?",
  preview: "MCQ · Which keyword borrows immutably?",
  full: {
    version: 1 as const,
    id: "i5",
    graderType: "deterministic" as const,
    status: "proposed" as const,
    prompt: "Which keyword borrows immutably?",
    body: { format: "mcq" as const, options: ["&", "&mut", "move"], answerIndex: 0 },
    hints: HINTS,
    artifactRef: { artifact: "prefab" as const, name: "quiz", props: {} },
    conceptLinks: ["c1"],
    episodeAnchor: "moment:1",
    provenance: { sessionId: "s1", tainted: false },
    difficultyEstimate: "struggled" as const,
    suggestedMisconceptions: ["borrow_vs_move"],
  },
});

goldenSuite("status-bar", statusBarPrefab, {
  mastery: [
    { concept: "move", mastery: 0.9 },
    { concept: "borrow", mastery: 0.4 },
    { concept: "lifetimes", mastery: undefined },
  ],
  reviewDebt: 7,
});

// The cost-meter variant (v0.2): the same bar with the session token/cost meter appended. costUsd
// present -> tokens + dollars.
goldenSuite("status-bar-cost", statusBarPrefab, {
  mastery: [
    { concept: "move", mastery: 0.9 },
    { concept: "borrow", mastery: 0.4 },
  ],
  reviewDebt: 3,
  usage: { totalTokens: 12345, costUsd: 0.0432 },
});

// The tokens-only variant: an adapter that reported tokens but no cost (the scripted adapter, or a
// model pi could not price) shows tokens alone — never a fabricated $0.
goldenSuite("status-bar-tokens", statusBarPrefab, {
  mastery: [{ concept: "move", mastery: 0.9 }],
  reviewDebt: 0,
  usage: { totalTokens: 850 },
});

goldenSuite("exit-ticket", exitTicketPrefab, {
  session: "s1",
  items: [
    { item: "i1", prompt: "What does move do?" },
    { item: "i2", prompt: "When is a value copied?" },
  ],
});

goldenSuite("editor-predict", editorPrefab, {
  item: "ce1",
  activity: "a1",
  prompt: "Predict the output:",
  context: "lesson" as const,
  hints: HINTS,
  shape: "predict_output" as const,
  source: "console.log(6 * 7);",
  language: "js" as const,
});

goldenSuite("editor-fix", editorPrefab, {
  item: "ce2",
  activity: "a1",
  prompt: "Fix the bug so add returns the sum:",
  context: "lesson" as const,
  hints: HINTS,
  shape: "fix_this" as const,
  source: "function add(a, b) {\n  return a - b;\n}",
  language: "js" as const,
});

goldenSuite("editor-blank", editorPrefab, {
  item: "ce3",
  activity: "a1",
  prompt: "Fill in the operator:",
  context: "lesson" as const,
  hints: HINTS,
  shape: "fill_in_blank" as const,
  source: "const n = 2 + 3;",
  language: "js" as const,
  region: [12, 13] as [number, number],
});

goldenSuite("output", outputPrefab, {
  source: "console.log('hello');\n40 + 2",
  language: "js" as const,
  result: {
    version: 1 as const,
    ok: true,
    output: "hello",
    value: "42",
    truncated: false,
    provenance: { sessionId: "s1", tainted: false },
  },
});

goldenSuite("output-truncated-error", outputPrefab, {
  source: "boom()",
  language: "js" as const,
  result: {
    version: 1 as const,
    ok: false,
    output: "partial",
    error: "boom is not defined",
    truncated: true,
    provenance: { sessionId: "s1", tainted: false },
  },
});

// The hint-stack widget at depth (v0.2 polish): two rungs taken, so the header reads "hints 2/3"
// and two numbered rungs (▸ 1/3, ▸ 2/3) stack below it with the "just tell me" escape hatch. This
// is the escalating-stack visual the v0.1 cut list named v0.2; the flat-affordance frame is covered
// by the quiz/flashcard/editor goldens (depth 0).
for (const width of WIDTHS) {
  test(`golden hint-stack-depth-2 @ ${width} cols`, async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, 16);
    try {
      // The Registrar grants level 1, then level 2, on successive nextHintLevel calls.
      let granted = 0;
      const client = new ScriptedClient([
        { method: "nextHintLevel", reply: { ok: 1 } },
        { method: "record", reply: { ok: null } },
      ]);
      // ScriptedClient matches by method only; override nextHintLevel to escalate 1→2 across calls.
      const realCall = client.call.bind(client);
      client.call = async (call) => {
        if (call.method === "nextHintLevel") {
          granted += 1;
          return {
            protocolVersion: 1,
            callId: `h${granted}`,
            elapsedMs: 0,
            result: { outcome: "ok", value: granted },
          };
        }
        return realCall(call);
      };
      const hint = hintAffordance({
        ctx: renderer,
        client,
        item: "i1",
        activity: "a1",
        hints: HINTS,
      });
      renderer.root.add(hint.view);
      await hint.request();
      await settle();
      await hint.request();
      await settle();
      await renderOnce();
      expect(captureCharFrame()).toMatchSnapshot();
    } finally {
      renderer.destroy();
    }
  });
}

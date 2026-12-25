import { afterEach, beforeEach, expect, test } from "bun:test";
import { Learner, PLAN } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const CTRL_B = "\x02";

test("PR 2 end-to-end: full-width 180-col TUI, Ctrl+B rail toggle, streamed SSE deltas, and crisp tmux Unicode blocks + Braille plot", async () => {
  learner.signIn();

  const blocks = {
    kind: "blocks",
    title: "KV Memory",
    caption: "Paged blocks eliminate reserved tail waste.",
    rows: [
      {
        label: "Contiguous",
        cells: [
          { text: "used", span: 2, tone: "good" },
          { text: "wasted", span: 4, tone: "bad" },
        ],
      },
      {
        label: "Paged",
        cells: [
          { text: "B0", span: 1, tone: "accent" },
          { text: "B1", span: 1, tone: "accent" },
        ],
      },
    ],
    links: [{ fromRow: 0, fromCell: 0, toRow: 1, toCell: 0, label: "paged" }],
  };

  const plot = {
    kind: "plot",
    caption: "KV cache memory vs sequence length.",
    x: "tokens",
    y: "GB",
    lines: [
      {
        label: "contiguous",
        points: [
          [0, 0],
          [8, 8],
        ],
      },
      {
        label: "paged",
        points: [
          [0, 0],
          [8, 3],
        ],
      },
    ],
  };

  learner.replies.push(
    // Streamed Turn 1: pure teach with fenced Python + blocks visual
    {
      streamChunks: 8,
      turn: {
        plan: PLAN,
        explainConcept: "shape",
        explain:
          "Look at paged allocation:\n```python\nblock_idx = token_pos // 16\n```\nBlocks grow on demand.",
        explainPicture: blocks,
      },
    },
    // Streamed Turn 2: free check with Braille plot
    {
      streamChunks: 6,
      turn: {
        explain: "Compare both scaling curves below.",
        explainPicture: plot,
        question: {
          concept: "insert",
          targetLevel: 2,
          form: "explain",
          kind: "free",
          text: "Why does the paged curve stay flat until a block fills?",
          rubric: ["allocates one block per 16 tokens", "avoids max_seq_len pre-allocation"],
          modelAnswer:
            "Blocks are allocated incrementally on demand rather than reserving max_seq_len.",
        },
      },
    },
  );

  // Run at 180x44 to verify full-width 70/30 layout (no narrow 142-col gutter!)
  const lesson = learner.run(["learn", "KV cache"], { cols: 180, rows: 44 });
  const f1 = await lesson.shows(
    "KV Memory",
    "Contiguous",
    "wasted",
    "Paged blocks eliminate reserved tail waste.",
    "block_idx = token_pos // 16",
    "ctrl-b panel",
  );
  // Crisp Unicode box-drawing, ZERO blurry half-blocks!
  expect(f1).toContain("┌");
  expect(f1).not.toMatch(/[▀-▟]{3}/);
  // Right rail sits cleanly near the right edge of the 180-col terminal!
  const railLine = f1.split("\n").find((l) => l.includes("shape of the tree")) ?? "";
  expect(railLine.indexOf("shape of the tree")).toBeGreaterThan(130);

  // Ctrl+B hides the right rail cleanly, then brings it back!
  lesson.type(CTRL_B);
  await lesson.hides("build a heap");
  await lesson.shows("KV cache Teaching");
  lesson.type(CTRL_B);
  await lesson.shows("build a heap");

  // Move to Turn 2 and verify crisp 2×4 Braille plot!
  lesson.say("Makes sense, show me the scaling curve.");
  const f2 = await lesson.shows(
    "━━ contiguous",
    "━━ paged",
    "KV cache memory vs sequence length.",
    "Why does the paged curve stay flat until a block fills?",
  );
  expect(f2).toMatch(/[\u2801-\u28ff]/);
  expect(f2).not.toMatch(/[▀-▟]{3}/);

  await lesson.quit();
}, 60_000);

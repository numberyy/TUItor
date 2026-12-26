import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choice, Learner, PLAN } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const TALL = { rows: 80 };
const ENTER = "\r";
const BACKSPACE = "\x7f";
const DOWN = "\x1b[B";
const HOME = "\x1b[H";
const END = "\x1b[F";
const RUN = "\x12"; // ctrl-r
const SUBMIT = "\x13"; // ctrl-s
const ESC = "\x1b";
const CTRL_C = "\x03";

// What request `n` (from 1) told the tutor's model: the last user message.
function told(n: number): string {
  const input = learner.requests[n - 1]?.body.input as { content: { text: string }[] }[];
  return input.at(-1)?.content[0]?.text ?? "";
}

function twice(text: string, language: "js" | "ts", starter: string): object {
  return {
    concept: "insert",
    targetLevel: 3,
    form: "apply",
    kind: "code",
    text,
    code: { language, starter, tests: ['twice("") === ""', 'twice("ab") === "abab"'] },
    modelAnswer: "function twice(s) { return s + s; }",
  };
}

test("a learner writes and runs code, finds it again after they leave, asks for help with it, and submits code", async () => {
  learner.signIn();
  learner.replies.push(
    {
      turn: {
        plan: PLAN,
        question: twice("Write twice(s): s joined to itself.", "js", "// your code"),
      },
    },
    // Natural "help me" in composer clarifies in place without closing the CodeBox!
    { text: "Return `s + s` from `twice(s)`." },
    {
      turn: {
        question: twice("Finish twice(s).", "ts", "function twice(s: string) {\n  return\n}"),
      },
    },
    { turn: { question: twice("Repair it.", "ts", "function twice(s: string) {\n  return s\n}") } },
    { turn: { question: choice("remove", "Which key goes first?") } },
  );
  const lesson = learner.run(["learn", "Strings"], TALL);
  await lesson.shows(
    "The app runs these tests on your code:",
    'twice("ab") === "abab"',
    "─ JavaScript ─",
    "// your code",
    "Write code above (ctrl-s), or ask any question here",
    "ctrl-s submit ctrl-r run tab indent esc leave",
  );
  // Tab inside the code editor inserts two spaces instead of blurring the editor.
  lesson.type("\t");
  await lesson.shows("  // your code", "ctrl-s submit");
  lesson.type(`${BACKSPACE}${BACKSPACE}`);
  lesson.type(`q = 1; while (true) {}${RUN}`);
  await lesson.shows(
    "error: the code ran too long and was stopped; look for a loop that does not end",
  );
  lesson.type(`${BACKSPACE} break } console.log("printed", q)${RUN}`);
  await lesson.shows("> printed 1");
  lesson.click("> printed 1");
  lesson.click("─ JavaScript ─");
  lesson.type(`; "x".repeat(300000)${ENTER}${RUN}`);
  await lesson.shows("> printed 1", "… cut, too long to show", "=> xxx");
  await lesson.quit();

  const firstLine = 'q = 1; while (true) { break } console.log("printed", q); "x".repeat(300000)';
  const second = learner.run(["resume"], TALL);
  await second.shows(`${firstLine} // your code`);
  second.type(`${DOWN}${END}${ENTER}function twice(s) {`);
  await second.shows("function twice(s) {");
  await second.closeWindow();

  const third = learner.run(["resume"], TALL);
  await third.shows(`${firstLine} // your code function twice(s) {`);
  expect(learner.requests).toHaveLength(1);
  third.type(ESC);
  await third.shows("q quit");
  third.type("\t");
  await third.shows("enter send");
  third.say("help me");
  const hinted = await third.shows("❯ help me", "Return `s + s` from `twice(s)`.");
  // CodeBox stays open with the learner's unsaved code intact!
  expect(hinted).toContain("─ JavaScript ─");
  expect(told(2)).toContain("Learner's current editor draft:");
  expect(told(2)).toContain("function twice(s) {");

  // Explicitly typing "just tell me" closes the CodeBox with unfinished code attached.
  third.say("just tell me");
  const helped = await third.shows(
    `❯ just tell me Your code (not submitted, so not graded): ${firstLine} // your code function twice(s) {`,
    "Finish twice(s).",
    "─ TypeScript ─",
  );
  expect(helped).not.toContain("─ JavaScript ─");
  const unfinished = JSON.stringify(`${firstLine}\n// your code\nfunction twice(s) {`);
  expect(told(3)).toContain(
    `(the learner asked: "just tell me"), with their unfinished code ${unfinished} (not graded)\n`,
  );

  third.type(`${DOWN}${END}${END} s${SUBMIT}`);
  await third.shows('~ Partly right 1 of 2 tests pass ✗ twice("ab") === "abab"', "Repair it.");
  expect(told(4)).toContain(
    `code ${JSON.stringify("function twice(s: string) {\n  return s\n}")} (1 of 2 tests pass; fails: twice("ab") === "abab")  -> partial`,
  );
  third.type(`${DOWN}${HOME}${HOME}s += s;${SUBMIT}`);
  const passed = await third.shows("✓ Right 2 of 2 tests pass", "Which key goes first?");
  expect(passed).not.toContain("─ TypeScript ─");
  expect(learner.requests).toHaveLength(5);
}, 60_000);

test("a failing code test shows its thrown runtime error to both learner and tutor, and --effort overrides take effect without restarting tuitord", async () => {
  learner.signIn();
  learner.replies.push(
    {
      turn: {
        plan: PLAN,
        question: twice("Write twice(s).", "ts", "function twice(s: string) {\n  return s;\n}"),
      },
    },
    { turn: { question: choice("remove", "Which key goes first?") } },
  );
  const lesson = learner.run(["learn", "Strings", "--effort", "medium"], TALL);
  await lesson.shows("Write twice(s).", "ctrl-s submit");
  lesson.type(`${DOWN}${HOME}throw new Error("boom"); ${SUBMIT}`);
  await lesson.shows(
    "0 of 2 tests pass",
    '✗ twice("") === "" — Error: boom',
    "Which key goes first?",
  );
  expect(told(2)).toContain('fails: twice("") === "" (Error: boom)');
  expect((learner.requests[0]?.body.reasoning as { effort?: string } | undefined)?.effort).toBe(
    "medium",
  );
  await lesson.quit();

  // A second session against the SAME live daemon picks up a new --effort and --model override.
  learner.replies.push({
    turn: { plan: PLAN, question: choice("shape", "Which key is at the root?") },
  });
  const second = learner.run(["learn", "Heaps", "--effort", "high"], TALL);
  await second.shows("Which key is at the root?");
  expect((learner.requests.at(-1)?.body.reasoning as { effort?: string } | undefined)?.effort).toBe(
    "high",
  );
  await second.quit();
}, 60_000);

const SWAPPED = {
  kind: "graph",
  caption: "The heap after one swap",
  directed: false,
  nodes: ["7", "1", "9", "8"],
  edges: [
    { from: 0, to: 1 },
    { from: 0, to: 2 },
    { from: 1, to: 3 },
  ],
};

// A problem with its solution in three steps.
function insertKey(key: number, picture?: object): object {
  return {
    concept: "insert",
    targetLevel: 3,
    form: "apply",
    kind: "free",
    text: `Insert ${key} into the heap [7, 8, 9]. What is the array?`,
    steps: [
      { text: `Put ${key} at the end.` },
      { text: `Swap ${key} and 8.`, picture },
      { text: `Swap ${key} and 7: [${key}, 7, 9, 8].` },
    ],
    rubric: ["places key at root after sifting up", "preserves remaining heap order"],
    modelAnswer: `[${key}, 7, 9, 8]`,
  };
}

test("a learner opens the first steps of a solution and does the rest, which is more after a right answer", async () => {
  learner.signIn();
  learner.replies.push(
    { turn: { plan: PLAN, question: choice("shape", "What is true of shape?") } },
    { turn: { question: insertKey(1, SWAPPED) } },
    {
      turn: {
        grade: {
          verdict: "correct",
          evidence: {
            matched: ["places key at root after sifting up"],
            missing: [],
            quote: "[1, 7, 9, 8]",
          },
        },
        question: insertKey(2),
      },
    },
    {
      turn: {
        grade: {
          verdict: "wrong",
          evidence: {
            matched: [],
            missing: ["places key at root after sifting up"],
            quote: "no idea",
          },
        },
        question: insertKey(3),
      },
    },
    { turn: { question: choice("remove", "Which key goes first?") } },
  );
  const lesson = learner.run(["learn", "Binary heaps"], TALL);
  await lesson.shows("What is true of shape?");
  lesson.say("A");
  await lesson.shows("Insert 1 into the heap", "press enter for step 1 of 3");
  lesson.type(ENTER);
  await lesson.shows("Step 1 of 3 Put 1 at the end.", "press enter for step 2 of 3");
  lesson.type(ENTER);
  const both = await lesson.shows(
    "Step 2 of 3 Swap 1 and 8.",
    "├── [1]",
    "└── [9]",
    "The heap after one swap",
    "You do the rest.",
  );
  expect(both.match(/Step 1 of 3/g)).toHaveLength(1);
  lesson.type(ENTER + CTRL_C);
  await lesson.ended(0);

  const again = learner.run(["resume"], TALL);
  const open = await again.shows("Put 1 at the end.", "Swap 1 and 8.", "You do the rest.");
  expect(open).not.toContain("Step 3 of 3");
  expect(learner.requests).toHaveLength(2);
  again.say("[1, 7, 9, 8]");
  await again.shows(
    "✓ Right",
    "Step 3 of 3 Swap 1 and 7",
    "Insert 2 into the heap",
    "press enter for step 1 of 3",
  );
  expect(told(3)).toContain("the learner opened 2 of 3 steps: Put 1 at the end. | Swap 1 and 8.");

  again.type(`   ${ENTER}`);
  await again.shows("Step 1 of 3 Put 2 at the end.");
  again.type(`${ENTER}no idea${ENTER}`);
  const missed = await again.shows(
    "❯ no idea",
    "✗ Not right",
    "Insert 3 into the heap",
    "press enter for step 1 of 3",
  );
  expect(missed).not.toContain("Swap 2 and");
  expect(told(4)).toContain("the learner opened 1 of 3 steps: Put 2 at the end.\n");

  again.type(ENTER);
  await again.shows("Step 1 of 3 Put 3 at the end.", "press enter for step 2 of 3");
  again.type(`just tell me${ENTER}${ENTER}`);
  const told3 = await again.shows(
    "❯ just tell me",
    "Step 2 of 3 Swap 3 and 8.",
    "Step 3 of 3 Swap 3 and 7",
    "Which key goes first?",
  );
  expect(told3).not.toContain("No step opened");
  expect(learner.requests).toHaveLength(5);
}, 60_000);

test("a Python code snippet renders with line numbers and highlight markers and survives into offline review", async () => {
  learner.signIn();
  const snippetQuestion = {
    concept: "insert",
    targetLevel: 3,
    form: "predict",
    kind: "free",
    snippet: {
      language: "python",
      filename: "sdpa.py",
      startLine: 20,
      highlightLines: [21],
      code: "scores = q @ k.transpose(-2, -1)\nprobs = torch.softmax(scores, dim=-1)",
    },
    text: "What fails on line 21 when d_k is large?",
    rubric: ["names missing sqrt(d_k) scaling", "explains softmax saturation"],
    modelAnswer: "Missing division by sqrt(d_k) causes softmax saturation.",
  };
  learner.replies.push(
    { turn: { plan: PLAN, question: snippetQuestion } },
    {
      turn: {
        grade: {
          verdict: "correct",
          evidence: {
            matched: ["names missing sqrt(d_k) scaling", "explains softmax saturation"],
            missing: [],
            quote: "Missing sqrt(d_k) scaling saturates softmax",
          },
        },
        question: choice("remove", "Which key goes first?"),
      },
    },
  );
  const lesson = learner.run(["learn", "PyTorch Attention"], TALL);
  await lesson.shows(
    "sdpa.py:20–21 (python)",
    "20 │ scores = q @ k.transpose(-2, -1)",
    "▸ 21 │ probs = torch.softmax(scores, dim=-1)",
    "What fails on line 21 when d_k is large?",
  );
  lesson.say("Missing sqrt(d_k) scaling saturates softmax.");
  await lesson.shows("Which key goes first?");
  await lesson.quit();
  const before = learner.requests.length;
  const review = learner.run(["review"], { ...TALL, daysLater: 30 });
  await review.shows(
    "sdpa.py:20–21 (python)",
    "▸ 21 │ probs = torch.softmax(scores, dim=-1)",
    "What fails on line 21 when d_k is large?",
  );
  review.say("softmax saturates without sqrt(d_k)");
  await review.shows("Model answer", "Were you right?");
  review.say("y");
  await review.shows("Review done: 1 of 1 right.");
  await review.quit();
  expect(learner.requests).toHaveLength(before);
}, 60_000);

test("tuitor learn --file grounds the tutor in real source code, auto-slices sourceRef, and keeps the excerpt for offline review", async () => {
  learner.signIn();
  const dir = mkdtempSync(join(tmpdir(), "tuitor-e2e-src-"));
  const file = join(dir, "sdpa.py");
  writeFileSync(
    file,
    [
      "import math",
      "def sdpa(q, k, v):",
      "    scores = q @ k.transpose(-2, -1)",
      "    weights = scores.softmax(dim=-1)",
      "    return weights @ v",
    ].join("\n"),
  );
  try {
    learner.replies.push(
      {
        turn: {
          plan: PLAN,
          question: {
            concept: "insert",
            targetLevel: 3,
            form: "flaw",
            kind: "free",
            sourceRef: { path: "sdpa.py", startLine: 2, endLine: 5, highlightLines: [3, 4] },
            text: "What numerical bug hides on lines 3–4 when head dim grows?",
            rubric: ["identifies missing sqrt(d_k) scaling", "connects to softmax saturation"],
            modelAnswer: "Missing division by math.sqrt(d_k) before softmax causes saturation.",
          },
        },
      },
      {
        turn: {
          grade: {
            verdict: "correct",
            evidence: {
              matched: ["identifies missing sqrt(d_k) scaling"],
              missing: [],
              quote: "divide scores by sqrt(d_k) before softmax",
            },
          },
          question: choice("remove", "Which key goes first?"),
        },
      },
    );
    const lesson = learner.run(["learn", "--file", file], TALL);
    await lesson.shows(
      "grounded in 1 source (sdpa.py;",
      "sdpa.py:2–5 (python)",
      "2 │ def sdpa(q, k, v):",
      "▸ 3 │     scores = q @ k.transpose(-2, -1)",
      "▸ 4 │     weights = scores.softmax(dim=-1)",
      "What numerical bug hides on lines 3–4 when head dim grows?",
    );
    expect(told(1)).toContain("Course sources (cite lines with question.sourceRef):");
    expect(told(1)).toContain("3|     scores = q @ k.transpose(-2, -1)");
    lesson.say("You forgot to divide scores by sqrt(d_k) before softmax.");
    await lesson.shows("Which key goes first?");
    await lesson.quit();

    // Remove the file on disk: offline review still shows the exact materialized excerpt.
    rmSync(dir, { recursive: true, force: true });
    const before = learner.requests.length;
    const review = learner.run(["review"], { ...TALL, daysLater: 30 });
    await review.shows(
      "sdpa.py:2–5 (python)",
      "▸ 3 │     scores = q @ k.transpose(-2, -1)",
      "What numerical bug hides on lines 3–4 when head dim grows?",
    );
    review.say("divide by sqrt(d_k)");
    await review.shows("Model answer", "Were you right?");
    review.say("y");
    await review.shows("Review done: 1 of 1 right.");
    await review.quit();
    expect(learner.requests).toHaveLength(before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

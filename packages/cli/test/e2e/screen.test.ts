import { afterEach, beforeEach, expect, test } from "bun:test";
import { choice, Learner, PLAN, until } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
// What a terminal with real pictures answers when the program asks for them.
const REAL_PICTURES = "\x1b_Gi=31337;OK\x1b\\";
// A part of a picture in any other terminal.
const BLOCKS = "█".repeat(20);

// A question that the learner answers in their own words.
function free(concept: string, text: string, extra: object = {}): object {
  return {
    concept,
    targetLevel: 4,
    form: "explain",
    kind: "free",
    text,
    rubric: ["states the key invariant", "explains why it holds"],
    modelAnswer: "because of the order",
    ...extra,
  };
}

// A search tree whose second edge goes to the node with the index `to`.
function tree(to = 2): object {
  return {
    kind: "graph",
    caption: "A search tree.",
    directed: false,
    nodes: ["8", "3", "10"],
    edges: [
      { from: 0, to: 1 },
      { from: 0, to },
    ],
  };
}

// The largest graph that the tutor may send.
function largest(): object {
  const name = (i: number) => `${i}`.padEnd(29, "w");
  return {
    kind: "graph",
    caption: "A ring.",
    directed: true,
    nodes: Array.from({ length: 16 }, (_, i) => name(i)),
    edges: Array.from({ length: 20 }, (_, i) => ({
      from: i % 16,
      to: (i < 16 ? i + 1 : i + 2) % 16,
      label: name(i),
    })),
  };
}

// The last message of the model request `n`, from 1.
function asked(n: number): string {
  const input = learner.requests[n - 1]?.body.input as { content: { text: string }[] }[];
  return input.at(-1)?.content[0]?.text ?? "";
}

test("a learner reads pictures, scrolls back and makes the window larger in the middle of an answer", async () => {
  learner.signIn();
  const first = (picture: object) => ({
    turn: { plan: PLAN, question: choice("shape", "Where does 5 go?", { picture }) },
  });
  const plot = {
    kind: "plot",
    caption: "The cost.",
    lines: [
      {
        label: "log n",
        points: [
          [1, 0],
          [8, 3],
        ],
      },
    ],
  };
  const formula = { kind: "formula", caption: "c = (2i + 2) / 1", tex: "c = \\frac{2i+2}{1}" };
  const drawing = {
    kind: "drawing",
    caption: "A box.",
    svg: '<rect x="80" y="80" width="400" height="200" fill="#8fb0ff"/>',
  };
  learner.replies.push(
    first(tree(3)),
    first(tree()),
    { turn: { question: free("insert", "Why is it fast?", { picture: plot }) } },
    {
      turn: {
        grade: {
          verdict: "correct",
          evidence: {
            matched: ["states the key invariant"],
            missing: [],
            quote: "Each step halves it",
          },
        },
        question: choice("remove", "Which child is it?", { picture: formula }),
      },
    },
    { turn: { question: choice("build", "Which side is longer?", { picture: drawing }) } },
  );
  const lesson = learner.run(["learn", "Binary heaps"], { cols: 50, rows: 16 });
  const small = (
    await lesson.shows("Where does 5 go?", "A search tree. 8 – 3, 8 – 10", "2.2k tokens")
  ).split("\n");
  expect(learner.requests).toHaveLength(2);
  expect(asked(2)).toContain("the picture's edge 0 -> 3 names a node that is not there");
  expect(small[0]).toContain("Teaching  ▸ shape of the tree");
  expect(small[13]).toContain("❯ Type A–C");
  expect(small[15]).toMatch(/^ +enter send .* 2\.2k tokens/);
  expect(small[15]).not.toContain("ctrl-c");

  lesson.type("the ");
  await lesson.shows("❯ the");
  lesson.type(PAGE_UP);
  await lesson.hides("C another wrong one");
  await lesson.shows("shape of the tree · level 1: recall it", BLOCKS, "❯ the");
  lesson.type(PAGE_DOWN);
  await lesson.shows("C another wrong one", "❯ the");

  lesson.resize(130, 40);
  const wide = await lesson.shows(
    "Teaching · target level 4",
    "▸ shape of the tree ───── 0/5",
    "build a heap ───── 0/5",
    "❯ the",
    "ctrl-c quit pgup scroll",
  );
  expect(wide.match(/Teaching · target level 4/g)).toHaveLength(1);
  lesson.say("right one");
  await lesson.shows(
    "❯ the right one",
    "✓ Right",
    "Why is it fast?",
    "The cost. log n: (1, 0)",
    "shape of the tree ━──── 1?",
    "▸ insert a key ───── 0/5",
  );

  lesson.say("Each step halves it.");
  await lesson.shows("Which child is it?", "c = (2i + 2) / 1");
  lesson.type(PAGE_UP);
  await lesson.hides("Which child is it?");
  lesson.say("A");
  await lesson.shows("Which side is longer?", "A box.", BLOCKS);
  await lesson.quit();
}, 60_000);

test("a learner completes the optional synthesis capstone, and can read the whole course again", async () => {
  learner.signIn();
  const question = (n: number, concept: string, picture = tree()) =>
    choice(concept, `Question ${n}?`, { targetLevel: 4, picture });
  const miss = {
    verdict: "wrong",
    misconception: "a heap is sorted",
    evidence: {
      matched: [],
      missing: ["states the key invariant"],
      quote: "A",
    },
  };
  const passCapstone = {
    verdict: "correct",
    evidence: {
      matched: ["states the key invariant"],
      missing: [],
      quote: "smallest key is at the root",
    },
  };
  learner.replies.push(
    { turn: { plan: PLAN, question: question(1, "shape", largest()) } },
    { turn: { question: question(2, "insert") } },
    { turn: { question: question(3, "remove") } },
    { turn: { question: free("build", "Question 4?", { picture: tree() }) } },
    { turn: { grade: miss, question: question(5, "build") } },
    // After Turn 5 (5th check, on build), daemon auto-runs Turn 6 re-test of shape (Question 1? MCQ).
    { turn: { question: question(6, "build") } },
    { turn: { question: question(7, "shape") } },
    { turn: { question: question(8, "insert") } },
    { turn: { question: question(9, "remove") } },
    // All 4 concepts now at level 4 -> enters optional capstone phase!
    { turn: { question: free("build", "Synthesis capstone question?", { form: "connect" }) } },
    { turn: { grade: passCapstone, completeCourse: true } },
  );
  const lesson = learner.run(["learn", "Binary heaps"]);
  for (let n = 1; n <= 5; n++) {
    await lesson.shows(`Question ${n}?`);
    lesson.say("A");
  }
  // Turn 6 is the automatic re-test of Turn 1 (shape MCQ).
  await lesson.shows("Question 1?", "A the right one");
  lesson.say("A");
  for (let n = 6; n <= 9; n++) {
    await lesson.shows(`Question ${n}?`);
    lesson.say("A");
  }
  expect(
    await lesson.shows("Capstone · optional synthesis", "Synthesis capstone question?"),
  ).not.toContain("Warning");
  lesson.say("The smallest key is at the root.");
  await lesson.shows(
    "Course complete.",
    ...PLAN.map(({ label }) => `${label} ━━━━─ 4/5`),
    "Weakest: build a heap, 1 miss (a heap is sorted)",
    "Your cards come back in `tuitor review`.",
    "The course is complete. Press tab, then q to quit",
  );
  await lesson.quit();

  const map = learner.run(["model"]);
  await map.shows("Binary heaps", "━━━━━━━━━━ 100% complete", "q quit");
  map.type("q");
  await map.ended(0);

  const home = learner.run([]);
  await home.shows("Your courses", "▸ Binary heaps ━━━━━━━━━━ 100% ✓", "enter continue");
  home.type("\r");
  await home.shows("Course complete.", "Press tab, then q to quit");
  home.type(PAGE_UP.repeat(20));
  await home.shows("shape of the tree · level 4", BLOCKS, "A ring.");
  home.type(REAL_PICTURES);
  await home.hides(BLOCKS);
  home.type(PAGE_DOWN);
  expect(await home.shows("A search tree.", "Question 2?")).not.toContain("8 – 3");
  for (const daemon of learner.processes("daemon")) process.kill(daemon);
  await home.ended(1);
  expect(home.text()).toContain("the daemon stopped");
  await until("the tutor process ends", () => learner.processes("agent").length === 0);
  // The terminal got the real pictures, compressed.
  expect(home.sent).toContain("\x1b_Ga=t");
  expect(home.sent.length).toBeLessThan(1_000_000);
  expect(learner.requests).toHaveLength(11);
}, 60_000);

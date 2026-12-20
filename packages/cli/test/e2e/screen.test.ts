import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

// The recording of the newest sitting: the size of its window, the sizes after it, and all that the
// terminal got.
function recording(): { size: object; resizes: string[]; output: string } {
  const dir = join(learner.dir, "recordings");
  const newest = readdirSync(dir).sort().at(-1);
  const lines = readFileSync(join(dir, newest ?? "none"), "utf8")
    .trimEnd()
    .split("\n");
  const [header, ...events] = lines.map((line) => JSON.parse(line));
  expect(header.version).toBe(3);
  const data = (code: "o" | "r"): string[] =>
    events.filter((event) => event[1] === code).map((event) => event[2]);
  return { size: header.term, resizes: data("r"), output: data("o").join("") };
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
        grade: { verdict: "correct" },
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
  expect(small[0]).toContain("Placement test 1/4  ▸ shape of the tree");
  expect(small[13]).toContain("❯ Type A–C");
  expect(small[15]).toMatch(/^ +enter send .* 2\.2k tokens/);
  expect(small[15]).not.toContain("ctrl-c");

  lesson.type("the ");
  await lesson.shows("❯ the");
  lesson.type(PAGE_UP);
  await lesson.hides("C another wrong one");
  await lesson.shows("Placement test · shape of the tree", BLOCKS, "❯ the");
  lesson.type(PAGE_DOWN);
  await lesson.shows("C another wrong one", "❯ the");

  lesson.resize(130, 40);
  const wide = await lesson.shows(
    "Placement test 1/4 · target level 4",
    "▸ shape of the tree ───── 0/5",
    "build a heap ───── 0/5",
    "❯ the",
    "ctrl-c quit pgup scroll",
  );
  expect(wide.match(/Placement test 1\/4/g)).toHaveLength(1);
  lesson.say("right one");
  const second = await lesson.shows(
    "❯ the right one",
    "✓ Right",
    "Why is it fast?",
    "The cost. log n: (1, 0)",
    "Placement test 2/4",
    "shape of the tree ━──── 1?",
    "▸ insert a key ───── 0/5",
  );
  expect(second).not.toContain("Placement test 1/4");

  lesson.say("Each step halves it.");
  await lesson.shows("Which child is it?", "c = (2i + 2) / 1");
  lesson.type(PAGE_UP);
  await lesson.hides("Which child is it?");
  lesson.say("A");
  await lesson.shows("Which side is longer?", "A box.", BLOCKS);
  expect(await lesson.quit()).toBe(0);

  const { size, resizes, output } = recording();
  expect(size).toEqual({ cols: 50, rows: 16 });
  expect(resizes).toEqual(["130x40"]);
  expect(output).toContain("Where does 5 go?");
}, 60_000);

test("a learner passes the final test, and can read the whole course again", async () => {
  learner.signIn();
  const question = (n: number, concept: string, picture = tree()) =>
    choice(concept, `Question ${n}?`, { targetLevel: 4, picture });
  const miss = { verdict: "wrong", misconception: "a heap is sorted" };
  learner.replies.push(
    { turn: { plan: PLAN, question: question(1, "shape", largest()) } },
    { turn: { question: question(2, "insert") } },
    { turn: { question: question(3, "remove") } },
    { turn: { question: free("build", "Question 4?", { picture: tree() }) } },
    { turn: { grade: miss, question: question(5, "build") } },
    { turn: { question: question(6, "build") } },
    { turn: { question: question(7, "shape") } },
    { turn: { question: question(8, "insert") } },
    { turn: { question: question(9, "remove") } },
    { turn: { question: question(10, "shape") } },
    { turn: { question: question(11, "insert") } },
    { turn: { question: question(12, "remove") } },
    { turn: { question: question(13, "build") } },
    { turn: { question: free("build", "Question 14?", { form: "connect" }) } },
    { turn: { grade: { verdict: "correct" } } },
  );
  const lesson = learner.run(["learn", "Binary heaps"]);
  for (let n = 1; n <= 9; n++) {
    await lesson.shows(`Question ${n}?`);
    lesson.say("A");
  }
  await lesson.shows(
    "Final test: one question per concept, then one that joins them. No teaching.",
  );
  for (let n = 10; n <= 13; n++) {
    await lesson.shows(`Question ${n}?`, `Final test ${n - 9}/5`);
    lesson.say("A");
  }
  expect(await lesson.shows("Question 14?", "Final test 5/5")).not.toContain("Warning");
  lesson.say("The smallest key is at the root.");
  await lesson.shows(
    "Course complete.",
    ...PLAN.map(({ label }) => `${label} ━━━━─ 4/5`),
    "Weakest: build a heap, 1 miss (a heap is sorted)",
    "Your cards come back in `tuitor review`.",
    "The course is complete. Press tab, then q to quit",
  );
  expect(asked(15)).toContain("This is the last answer of the final test.");
  expect(await lesson.quit()).toBe(0);

  const map = learner.run(["model"]);
  await map.shows("Binary heaps", "━━━━━━━━━━ 100% complete", "q quit");
  map.type("q");
  expect(await map.ended()).toBe(0);

  const home = learner.run([]);
  await home.shows("Your courses", "▸ Binary heaps ━━━━━━━━━━ 100% ✓", "enter continue");
  home.type("\r");
  await home.shows("Course complete.", "Press tab, then q to quit");
  home.type(PAGE_UP.repeat(20));
  await home.shows("Placement test · shape of the tree", BLOCKS, "A ring.");
  home.type(REAL_PICTURES);
  await home.hides(BLOCKS);
  home.type(PAGE_DOWN);
  expect(await home.shows("A search tree.", "Question 2?")).not.toContain("8 – 3");
  for (const daemon of learner.processes("daemon")) process.kill(daemon);
  expect(await home.ended()).toBe(1);
  expect(home.text()).toContain("the daemon stopped");
  await until("the tutor process ends", () => learner.processes("agent").length === 0);
  // The recording holds all that the terminal got: the real pictures too, compressed.
  const { output } = recording();
  expect(output).toContain("\x1b_Ga=t");
  expect(output.length).toBeLessThan(1_000_000);
  expect(learner.requests).toHaveLength(15);
}, 60_000);

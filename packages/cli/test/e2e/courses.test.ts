import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { choice, Learner, PLAN, type Reply, until } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const WIDE = { cols: 130 };
const LATER = { daysLater: 30 };
const DOWN = "\x1b[B";

test("at mastery, the tutor learns which question forms level 5 still needs", async () => {
  learner.signIn();
  const edge = (text: string) => choice("shape", text, { targetLevel: 5, form: "edge" });
  learner.replies.push(
    { turn: { plan: PLAN, question: edge("Which tree breaks the heap order?") } },
    { turn: { question: edge("Which array is not a heap?") } },
    new Promise<Reply>(() => {}),
  );
  const lesson = learner.run(["learn", "heaps", "--mastery"], WIDE);
  await lesson.shows("Which tree breaks the heap order?");
  lesson.say("A");
  await lesson.shows("Which array is not a heap?");
  lesson.say("A");
  await until("the tutor asks the model again", () => learner.requests.length === 3);
  expect(JSON.stringify(learner.requests[2]?.body.input)).toContain(
    "- shape (shape of the tree): level 4, provisional 5?; for level 5 still needs target 5 right check of form explain (the learner teaches it back)",
  );
  await lesson.quit();
});

test("a learner keeps one course for each topic, goes on from the home screen, reads the map and forgets a course", async () => {
  learner.signIn();
  learner.replies.push(
    {
      turn: {
        plan: PLAN,
        question: choice("shape", "What does one look rule out?", { targetLevel: 2 }),
      },
    },
    { turn: { question: choice("shape", "What must the list be?", { targetLevel: 2 }) } },
    {
      turn: {
        question: {
          concept: "insert",
          targetLevel: 2,
          form: "explain",
          kind: "free",
          text: "Where is the key when it is not the middle one?",
          rubric: ["states the key is in one half", "rules out the other half"],
          modelAnswer: "in one half",
        },
      },
    },
    {
      turn: {
        grade: {
          verdict: "wrong",
          misconception: "keeps both halves",
          evidence: {
            matched: [],
            missing: ["states the key is in one half"],
            quote: "still in the whole list",
          },
        },
        question: choice("remove", "When does the search end?"),
      },
    },
    new Promise<Reply>(() => {}),
  );
  const first = learner.run(["learn", "teach", "me", "binary", "search", "--mastery"], WIDE);
  await first.shows("Binary search", "target level 5", "What does one look rule out?");
  expect(JSON.stringify(learner.requests[0]?.body.input)).toContain("Topic: Binary search");
  first.say("A");
  await first.shows("What must the list be?");
  first.say("A");
  await first.shows("shape of the tree: level 2? → 2", "Where is the key");
  first.say("still in the whole list");
  await first.shows("✗ Not right: keeps both halves", "When does the search end?");
  await first.quit();

  const same = learner.run(["learn", "EXPLAIN BINARY SEARCH VISUALLY"], WIDE);
  await same.shows(
    'close match: resuming your existing track "Binary search"',
    "target level 5",
    "When does the search end?",
  );
  await same.quit();
  expect(learner.requests).toHaveLength(4);

  const second = learner.run(["learn", "rust"]);
  await second.shows("Planning your course");
  await until("the tutor of the second course", () => learner.requests.length === 5);
  await second.quit();

  const newest = await learner.output(["model"]);
  expect(newest.code).toBe(0);
  expect(newest.text).toStartWith(
    "Nothing mapped in Rust (your most recent course) yet. Courses with a skill map:\n  Binary search\n",
  );
  expect(await learner.output(["model", "rust"])).toEqual({
    code: 0,
    text: "Nothing mapped in Rust yet — continue the course to build it up.",
  });

  const home = learner.run([], LATER);
  await home.shows("▸ Rust no map yet", "Binary search ━───────── 10% 3 due", "3 cards are due.");
  home.type(DOWN);
  await home.shows("▸ Binary search");
  home.type("\r");
  await home.shows("When does the search end?");
  await home.quit();

  const map = learner.run(["model", "BINARY", "SEARCH", "visually"], LATER);
  await map.shows(
    "10% of the way to level 5",
    "shape of the tree ━━─── 2/5 2 due",
    "insert a key ───── 0/5 1 due keeps both halves",
    "remove the root ───── 0/5 build a heap",
    "3 apply it to a new case",
  );
  map.type("q");
  await map.ended(0);
  expect(learner.requests).toHaveLength(5);

  expect(await learner.output(["forget", "binary", "search", "explained", "--yes"])).toEqual({
    code: 1,
    text:
      'tuitor: "binary search explained" is not the name of one course. Your courses:\n' +
      "  Rust  (track:rust)\n  Binary search  (track:binary-search)",
  });
  expect(await learner.output(["forget", "track:binary-search"])).toEqual({
    code: 0,
    text: 'would forget "Binary search" (4 concepts, 4 turns, 3 sessions). Re-run with --yes to delete.',
  });
  const open = learner.run(["model", "track:binary-search"]);
  await open.shows("shape of the tree");
  expect(await learner.output(["forget", "binary", "search", "--yes"])).toEqual({
    code: 0,
    text: 'forgot "Binary search" (4 concepts, 4 turns, 3 sessions)',
  });
  for (const file of ["tuitor.db", "tuitor.db-wal"]) {
    const bytes = readFileSync(join(learner.dir, file), "latin1");
    const words = ["Binary search", "binary-search", "still in the whole list"];
    expect(words.filter((w) => bytes.includes(w))).toEqual([]);
  }
  open.type("\r");
  await open.ended(1);
  expect(open.text()).toContain("tuitor: track track:binary-search does not exist");
  expect(await learner.output(["model", "binary search"])).toEqual({
    code: 1,
    text: 'tuitor: no course matches "binary search". Your courses:\n  Rust',
  });
}, 60_000);

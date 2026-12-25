import { afterEach, beforeEach, expect, test } from "bun:test";
import { choice, Learner, PLAN, type Reply, until } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

// A question that the learner answers in their own words.
function open(concept: string, text: string): object {
  return {
    concept,
    targetLevel: 1,
    form: "explain",
    kind: "free",
    text,
    rubric: ["explains the core mechanism clearly", "names the key structural step"],
    modelAnswer: "the right words",
  };
}

// What the last model request says about the course.
function lastRequest(): string {
  const request = learner.requests.at(-1);
  if (!request) throw new Error("no model request yet");
  const { input } = request.body as { input: { content: { text: string }[] }[] };
  return input.at(-1)?.content[0]?.text ?? "";
}

const times = (text: string, part: string): number => text.split(part).length - 1;

const paste = (text: string): string => `\x1b[200~${text}\x1b[201~`;

test("a learner starts a course, quits while the tutor thinks, and continues on two screens", async () => {
  learner.signIn();
  const plan = Promise.withResolvers<Reply>();
  const never = new Promise<Reply>(() => {});
  learner.replies.push(
    plan.promise,
    { turn: { question: open("insert", "How does a new key find its place?") } },
    {
      turn: {
        grade: {
          verdict: "correct",
          evidence: {
            matched: ["explains the core mechanism clearly"],
            missing: [],
            quote: "swaps with its parent",
          },
        },
        question: choice("remove", "Which key moves to the root?"),
      },
    },
    never,
  );
  const lesson = learner.run(["learn", "Binary heaps"], { rows: 50 });
  const start = await lesson.shows(
    "Binary heaps The tutor plans your course",
    "Planning your course — teaching starts directly at your level",
    "The tutor is thinking",
    "enter send tab shortcuts ctrl-c quit",
  );
  expect(start).not.toContain("tokens");
  plan.resolve({
    turn: {
      plan: PLAN,
      question: choice("shape", "Which key is at the root?", { targetLevel: 2 }),
    },
  });
  await lesson.shows(
    "Binary heaps Teaching",
    "shape of the tree · level 2: explain it in your own words",
    "Which key is at the root?",
    "A the right one",
    "1.1k tokens",
  );
  await lesson.hides("The tutor is thinking");
  expect(lastRequest()).toContain("Concepts: none yet");
  expect(JSON.stringify(learner.requests[0]?.body)).toContain('"name":"tutor_turn"');
  lesson.say("A");
  await lesson.shows(
    "❯ A ✓ Right ▲ shape of the tree: level 0 → 2? insert a key · level 1: recall it How does a new key find its place?",
    "2.2k tokens",
  );
  lesson.say("  it swaps with its parent  ");
  await lesson.shows(
    "❯ it swaps with its parent ✓ Right ▲ insert a key: level 0 → 1? remove the root · level 1: recall it Which key moves to the root?",
    "3.3k tokens",
  );
  expect(lastRequest()).toContain('learner: "it swaps with its parent"\n');
  lesson.say("A");
  const waiting = await lesson.shows("remove the root: level 0 → 1?", "The tutor is thinking");
  expect(times(waiting, "Which key is at the root?")).toBe(1);
  expect(times(waiting, "❯ it swaps with its parent")).toBe(1);
  expect(times(waiting, "✓ Right")).toBe(3);
  await until("the tutor asks the model", () => learner.requests.length === 4);
  const daemon = learner.processes("daemon");
  lesson.type("\t");
  await lesson.shows("r just tell me p progress q quit tab type");
  lesson.type("q");
  await lesson.ended(0);
  await until("the tutor process ends", () => learner.processes("agent").length === 0);

  learner.replies.push(
    { turn: { question: choice("build", "How long does it take to build a heap?") } },
    { turn: { question: choice("shape", "Is a heap sorted?") } },
  );
  const left = learner.run(["resume"], { rows: 50 });
  await left.shows("How long does it take to build a heap?", "1.1k tokens");
  expect(learner.processes("daemon")).toEqual(daemon);
  const right = learner.run(["resume"], { rows: 50 });
  const history = await right.shows(
    "Which key is at the root?",
    "❯ it swaps with its parent",
    "How long does it take to build a heap?",
  );
  expect(times(history, "✓ Right")).toBe(3);
  left.say("A");
  await left.shows("build a heap: level 0 → 1?", "Is a heap sorted?");
  const caughtUp = await right.shows("build a heap: level 0 → 1?", "Is a heap sorted?");
  expect(times(caughtUp, "✓ Right")).toBe(4);

  const toRight = Promise.withResolvers<Reply>();
  const toLeft = Promise.withResolvers<Reply>();
  learner.replies.push(toRight.promise, toLeft.promise);
  // Turn 5 is the 5th check, so answering it triggers an automatic re-test of turn 2 (zero LLM call).
  right.say("A");
  await right.shows(
    "A question from earlier (re-test) · insert a key",
    "How does a new key find its place?",
  );
  await left.shows("A question from earlier (re-test) · insert a key");
  right.say("it swaps with its parent");
  await until("the tutor of the right screen asks", () => learner.requests.length === 7);
  expect(lastRequest()).not.toContain("-> wrong");
  left.say("go on");
  await left.shows("Queued for the tutor's next turn.", "The tutor is thinking");
  await until("the tutor of the left screen asks", () => learner.requests.length === 8);
  toRight.resolve({
    turn: {
      grade: {
        verdict: "correct",
        evidence: {
          matched: ["explains the core mechanism clearly"],
          missing: [],
          quote: "swaps with its parent",
        },
      },
      question: choice("shape", "Is the last row full?"),
    },
  });
  await right.shows("Is the last row full?");
  await left.shows("Is the last row full?");
  toLeft.resolve({
    turn: {
      grade: {
        verdict: "correct",
        evidence: {
          matched: ["explains the core mechanism clearly"],
          missing: [],
          quote: "swaps with its parent",
        },
      },
      question: choice("shape", "Is this too late?"),
    },
  });
  learner.replies.push({ turn: { question: choice("insert", "How far can a new key move?") } });
  left.say("A");
  expect(await left.shows("How far can a new key move?")).not.toContain("could not make");
  await right.shows("How far can a new key move?");
  expect(learner.requests).toHaveLength(9);
}, 60_000);

test("a learner gets an earlier question again, asks mid-MCQ, gives up, and clicks and pastes while they type", async () => {
  learner.signIn();
  const ask = (concept: string, n: number, extra: object = {}) =>
    choice(concept, `Question ${n}?`, { targetLevel: 2, ...extra });
  learner.replies.push(
    { turn: { plan: PLAN, question: ask("shape", 1) } },
    { turn: { question: ask("insert", 2) } },
    { turn: { question: ask("remove", 3) } },
    { turn: { question: ask("build", 4) } },
    { turn: { question: ask("shape", 5) } },
    // Natural question "why?" on the re-test MCQ routes as a non-destructive side clarification!
    { text: "Think about which option preserves heap order." },
    {
      turn: {
        explain: "Each row is full.",
        question: ask("insert", 6, { options: ["O(n)", "O(log n)", "O(1)"], answerIndex: 1 }),
      },
    },
    { turn: { explain: "Not the last row.", question: open("shape", "Question 7?") } },
    {
      turn: {
        grade: {
          verdict: "partial",
          evidence: {
            matched: ["explains the core mechanism clearly"],
            missing: ["names the key structural step"],
            quote: "each row is full",
          },
        },
        question: ask("shape", 8),
      },
    },
  );
  const lesson = learner.run(["learn", "Binary heaps"], { cols: 130, rows: 50 });
  // The map stands beside the lesson, so a map in the lesson is the second one.
  const mapInLesson = (title: string) =>
    until(`the map "${title}" in the lesson`, () => times(lesson.text(), title) === 2);
  await lesson.shows("Question 1?");
  lesson.say("A");
  await lesson.shows("Question 2?");
  lesson.say("Show progress");
  await mapInLesson("Teaching · target level 4");
  for (const n of [2, 3, 4]) {
    lesson.say("A");
    await lesson.shows(`Question ${n + 1}?`);
  }
  await lesson.shows("shape of the tree · level 2: explain it in your own words");
  lesson.say("A");
  // Turn 5 is the 5th check: confirms shape 2? → 2 and triggers an automatic re-test of Turn 2 (insert).
  await lesson.shows(
    "shape of the tree: level 2? → 2",
    "A question from earlier (re-test) · insert a key",
    "Question 2?",
  );
  lesson.say("why?");
  await lesson.shows("❯ why?", "Think about which option preserves heap order.");
  lesson.say("Just tell me.");
  await lesson.shows(
    "✗ Not right",
    "insert a key: level 2? → 0",
    "Each row is full.",
    "Question 6?",
  );
  expect(learner.requests).toHaveLength(7);
  expect(lastRequest()).toContain('(the learner asked: "just tell me")  -> wrong');

  lesson.type("\tp");
  await mapInLesson("Teaching · target level 4");
  lesson.type("r");
  const told = await lesson.shows("Not the last row.", "Question 7?");
  expect(times(told, "❯ just tell me")).toBe(2);
  expect(times(told, "✗ Not right")).toBe(1);
  expect(lastRequest()).toContain('(the learner asked: "just tell me")\n');

  const typed = "quite regular: ";
  const pasted = `each row is full\rexcept the last one\n${"and so on ".repeat(1_100)}`;
  lesson.type("quite ");
  await lesson.shows("❯ quite");
  lesson.click("target level 4");
  lesson.type("regular: ");
  await lesson.shows("❯ quite regular:");
  lesson.click("Question 7?");
  lesson.type(paste(pasted));
  await lesson.shows("Full: 10,000 characters, the rest is cut");
  lesson.type("\r");
  await lesson.shows("~ Partly right", "Question 8?");
  const answer = `${typed}${pasted}`.replace(/[\r\n]/g, " ").slice(0, 10_000);
  expect(lastRequest()).toContain(`learner: "${answer.trim()}"\n`);
  expect(learner.requests).toHaveLength(9);
}, 60_000);

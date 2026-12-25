import { afterEach, beforeEach, expect, test } from "bun:test";
import { choice, Learner, PLAN, until } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const LATER = 30;
const ONE_HOUR = 1 / 24;
const CTRL_S = "\x13";
const CLICK_ON_TRANSCRIPT = "\x1b[<0;20;8M\x1b[<0;20;8m";

const insertQuestion = {
  concept: "insert",
  targetLevel: 2,
  form: "explain",
  kind: "free",
  text: "Where does a new key go first?",
  rubric: ["states the new key starts at the end of the array", "places it in the last row"],
  modelAnswer: "in the next free place of the last row",
};
const rootQuestion = {
  concept: "shape",
  targetLevel: 2,
  form: "apply",
  kind: "code",
  text: "Write root(h): the key at the root of the heap h.",
  code: {
    language: "js",
    starter: "// your code",
    tests: ["root([7, 3]) === 7", "root([4]) === 4"],
  },
  modelAnswer: "const root = (h) => h[0];",
};

// An AI program that started `tuitor mcp` and speaks the MCP protocol with it, one JSON line each way.
async function mcpHost(daysLater: number) {
  const proc = Bun.spawn({
    ...learner.command(["mcp"], { TUITOR_E2E_DAYS_LATER: String(daysLater) }),
    stdin: "pipe",
    stdout: "pipe",
  });
  let text = "";
  void (async () => {
    for await (const part of proc.stdout.pipeThrough(new TextDecoderStream())) text += part;
  })();
  let id = 0;
  const ask = async (method: string, params: object) => {
    id += 1;
    const n = id;
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
    return until(`the answer of tuitor mcp to ${method}`, () => {
      const lines = text.split("\n").slice(0, -1);
      return lines.map((line) => JSON.parse(line)).find((m) => m.id === n)?.result;
    });
  };
  await ask("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "host", version: "1" },
  });
  return {
    tools: async (): Promise<string[]> =>
      (await ask("tools/list", {})).tools.map((t: { name: string }) => t.name),
    call: async (name: string) => {
      const { content, isError } = await ask("tools/call", { name, arguments: {} });
      expect(isError).toBeFalsy();
      return JSON.parse(content[0].text);
    },
    close: (): Promise<number> => {
      proc.stdin.end();
      return proc.exited;
    },
  };
}

test("a learner reviews the due cards with no tutor, and an AI program reads the cards and the levels", async () => {
  learner.signIn();
  learner.replies.push(
    {
      turn: {
        plan: PLAN,
        question: choice("shape", "Which key is at the root?", { targetLevel: 2 }),
      },
    },
    { turn: { question: insertQuestion } },
    {
      turn: {
        grade: {
          verdict: "correct",
          evidence: {
            matched: ["states the new key starts at the end of the array"],
            missing: [],
            quote: "at the end of the array",
          },
        },
        question: choice("remove", "Which key goes to the root?", { targetLevel: 2 }),
      },
    },
    {
      turn: {
        question: choice("build", "How long does it take to build a heap?", {
          targetLevel: 2,
          options: ["O(1)", "O(n)", "O(n log n)"],
          answerIndex: 1,
        }),
      },
    },
    { turn: { question: rootQuestion } },
  );
  const lesson = learner.run(["learn", "Binary heaps"]);
  await lesson.shows("Which key is at the root?");
  lesson.say("A");
  await lesson.shows("Where does a new key go first?");
  lesson.say("at the end of the array");
  await lesson.shows("Which key goes to the root?");
  lesson.say("A");
  await lesson.shows("How long does it take");
  lesson.say("B");
  await lesson.shows("Write root(h)", "ctrl-s submit");
  lesson.type(`const root = (h) => h[0];\r${CTRL_S}`);
  // 5th check triggers an automatic re-test (zero extra LLM call).
  await lesson.shows(
    "2 of 2 tests pass",
    "shape of the tree: level 2? → 2",
    "A question from earlier (re-test)",
  );
  await lesson.quit();
  const requests = learner.requests.length;
  expect(requests).toBe(5);

  const today = Bun.spawn({ ...learner.command(["review"]), stdout: "pipe" });
  expect(await new Response(today.stdout).text()).toBe(
    "Nothing due right now — your review queue is empty.\n",
  );

  const host = await mcpHost(LATER);
  expect(await host.tools()).toEqual(["get_due_reviews", "get_learner_profile"]);
  const due = await host.call("get_due_reviews");
  expect(due.count).toBe(5);
  expect(due.due[1]).toEqual({
    course: "Binary heaps",
    concept: "insert a key",
    kind: "free",
    question: "Where does a new key go first?",
  });
  const shape = { concept: "shape of the tree", level: 2, due: 2, misconceptions: [] };
  const placed = { level: 0, provisional: 2, due: 1, misconceptions: [] };
  expect(await host.call("get_learner_profile")).toEqual({
    courses: [
      {
        course: "Binary heaps",
        phase: "teach",
        targetLevel: 4,
        due: 5,
        concepts: [shape, ...PLAN.slice(1).map((p) => ({ concept: p.label, ...placed }))],
      },
    ],
  });

  const review = learner.run(["review"], { daysLater: LATER });
  await review.shows("card 1 of 5", "5 due", "Binary heaps · shape of the tree", "A the right one");
  review.say("maybe");
  await review.shows("Not taken: pick one of the options");
  review.say("B");
  await review.shows(
    "✗ Not right The right answer: A the right one ▼ shape of the tree: level 2 → 1",
    "Where does a new key go first?",
  );
  review.type(CLICK_ON_TRANSCRIPT);
  review.say("queue it at the end");
  await review.shows(
    "queue it at the end",
    "in the next free place of the last row",
    "Were you right?",
  );
  review.say("maybe");
  await review.shows("Type y (right), p (partly) or n (not right)");
  review.say("p");
  await review.shows("~ Partly right", "insert a key: level 2? → 0", "Which key goes to the root?");
  review.say("A");
  await review.shows("✓ Right", "How long does it take to build a heap?");
  review.say("O(n)");
  await review.shows(
    "card 5 of 5",
    "Write root(h)",
    "The app runs these tests on your code:",
    "root([4]) === 4",
    "// your code",
    "ctrl-s submit",
  );
  review.type(`const root = (queue) => queue[1];\r${CTRL_S}`);
  const end = await review.shows(
    "0 of 2 tests pass",
    "✗ root([7, 3]) === 7",
    "The right answer:",
    "const root = (h) => h[0];",
    "shape of the tree: level 1 → 0",
    "Review done: 2 of 5 right.",
    "Review done. Press tab, then q to quit",
    "0 due",
  );
  expect(end).not.toContain("remove the root: level");
  expect(end).not.toContain("build a heap: level");
  await review.quit();
  expect(review.text()).toContain("Review done: 5 of 5 card(s), 2 right — zero tokens.");

  expect((await learner.output(["stop"])).code).toBe(0);
  expect(learner.processes("daemon")).toEqual([]);
  expect(await host.call("get_due_reviews")).toEqual({ count: 0, due: [] });
  expect(learner.processes("daemon")).toHaveLength(1);
  expect(await host.close()).toBe(0);

  const again = learner.run(["review"], { daysLater: LATER + ONE_HOUR });
  await again.shows("card 1 of 3", "Which key is at the root?");
  again.say("A");
  await again.shows("Where does a new key go first?");
  again.say("after the last key");
  await again.shows("Were you right?");
  again.say("y");
  await again.shows("card 3 of 3", "Write root(h)", "ctrl-s submit");
  again.type("\x1b");
  await again.shows("q quit");
  again.type("\t");
  await again.shows("enter send");
  again.say("the first key");
  await again.shows("Write your code in the editor above, then press ctrl-s");
  again.type("\t");
  await again.shows("ctrl-s submit");
  again.type(`const root = (h) => h[0];\r${CTRL_S}`);
  expect(await again.shows("2 of 2 tests pass", "Review done: 3 of 3 right.")).not.toContain(
    "level",
  );
  await again.quit();
  expect(learner.requests).toHaveLength(requests);
}, 60_000);

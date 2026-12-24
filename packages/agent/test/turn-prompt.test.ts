import { expect, test } from "bun:test";
import type { TrackState } from "@tuitor/schemas";
import { stateBlock } from "../src/turn-prompt";

// The per-turn state block the model reads: the final test's progress, the re-test tag on the record,
// and the one turn that may leave its question out.

const question = (concept: string) => ({
  concept,
  targetLevel: 4,
  form: "recall" as const,
  kind: "free" as const,
  text: `q on ${concept}`,
  modelAnswer: "a",
});

const FINAL: TrackState = {
  track: "track:bs",
  topic: "Binary search",
  posture: "teach",
  targetLevel: 4,
  phase: "final",
  placement: { asked: 4, length: 4 },
  final: { asked: 4, length: 5, left: [] },
  concepts: [{ id: "halving", label: "rule out half", level: 4 }],
  explainAllowed: [],
  turns: 12,
  owed: true,
  endsIfCorrect: false,
  weakest: [],
  exchanges: [
    { turn: 10, phase: "teach", retestOf: 3, question: question("halving"), verdict: "correct" },
    { turn: 12, phase: "final", question: question("halving"), reply: { kind: "text", text: "x" } },
  ],
};

test("the final test's progress, and the rows the app asked again", () => {
  const block = stateBlock(FINAL);
  expect(block).toContain(
    "Phase: final (4 of 5 final-test questions asked; not yet asked: none (ask the integrative question))",
  );
  expect(block).toContain("#10 [teach, re-test] free on halving");
  expect(block).toContain("#12 [final] free on halving");
  expect(block).not.toContain("course is complete");
});

test("a concept at level 4 of a target 5 course shows the forms that level 5 still needs", () => {
  const block = stateBlock({
    ...FINAL,
    targetLevel: 5,
    phase: "teach",
    concepts: [
      { id: "halving", label: "rule out half", level: 4, formsLeft: ["explain"] },
      { id: "bounds", label: "lo and hi", level: 4, formsLeft: ["edge", "explain"] },
      { id: "invariant", label: "target stays in range", level: 0, provisional: 3 },
    ],
  });
  expect(block).toContain(
    "- halving (rule out half): level 4; for level 5 it still needs a right answer at target 5 to a question of form explain (the learner teaches it back)\n",
  );
  expect(block).toContain(
    "- bounds (lo and hi): level 4; for level 5 it still needs a right answer at target 5 to a question of form edge (an edge case) and to one of form explain (the learner teaches it back)\n",
  );
  expect(block).toContain(
    "- invariant (target stays in range): level 0, placement says 3?; go on at target 3\n",
  );
});

test("a placement level says where to go on: not above the course's target, and not once it is there", () => {
  const placed = (level: number) =>
    stateBlock({
      ...FINAL,
      concepts: [{ id: "bounds", label: "lo and hi", level, provisional: 5 }],
    });
  expect(placed(0)).toContain("level 0, placement says 5?; go on at target 4\n");
  expect(placed(4)).toContain("level 4, placement says 5?\n");
});

test("a question from before the last 12 is one line with its result, so the tutor does not ask it again", () => {
  const asked = (turn: number, text: string, extra: object = {}) => ({
    turn,
    phase: "teach" as const,
    question: { ...question("halving"), text },
    reply: { kind: "text" as const, text: "x" },
    verdict: "correct" as const,
    ...extra,
  });
  const block = stateBlock({
    ...FINAL,
    exchanges: [
      asked(1, "Which half goes?", { verdict: "wrong", misconception: "keeps both halves" }),
      asked(2, "Which half goes?", { retestOf: 1 }),
      asked(3, "w".repeat(200)),
      ...Array.from({ length: 12 }, (_, i) => asked(i + 4, `Question ${i + 4}?`)),
    ],
  });
  expect(block).toContain(
    `Earlier questions (oldest first):\n#1 halving, target 4, wrong (keeps both halves): Which half goes?\n#3 halving, target 4, correct: ${"w".repeat(120)} …\n\nRecent exchanges (oldest first):\n#4 [teach]`,
  );
});

test("the last answer of the final test: a correct grade alone completes the course", () => {
  expect(stateBlock({ ...FINAL, endsIfCorrect: true })).toContain(
    "If you grade it correct, the course is complete: send only the grade, with no question.",
  );
  expect(stateBlock({ ...FINAL, phase: "teach", retestAfterGrade: true })).toContain(
    "A re-test card is due after your grade.",
  );
});

test("a code exchange shows the starter, the tests, and which tests the learner's code failed, and unfinished code", () => {
  const codeQuestion = {
    ...question("halving"),
    kind: "code" as const,
    code: {
      language: "js" as const,
      starter: "function sum(xs) {}",
      tests: ["sum([1, 2]) === 3", "sum([]) === 0"],
    },
  };
  const block = stateBlock({
    ...FINAL,
    phase: "teach",
    exchanges: [
      {
        turn: 12,
        phase: "teach",
        question: codeQuestion,
        reply: {
          kind: "code",
          code: "function sum(xs) { return xs.reduce((a, b) => a + b); }",
          run: { passed: [true, false], errors: [null, "TypeError: empty array"] },
        },
        verdict: "partial",
      },
      {
        turn: 13,
        phase: "teach",
        question: codeQuestion,
        reply: {
          kind: "code",
          code: "function sum(",
          run: { passed: [false, false], error: "SyntaxError" },
        },
        verdict: "wrong",
      },
      {
        turn: 14,
        phase: "teach",
        question: codeQuestion,
        reply: { kind: "text", text: "what is xs?", draft: "function sum(xs) { let t = 0; }" },
      },
      {
        turn: 15,
        phase: "teach",
        question: codeQuestion,
        reply: { kind: "tellMe", draft: "function sum(xs) { xs; }" },
      },
    ],
  });
  expect(block).toContain(
    'learner: "what is xs?", with their unfinished code "function sum(xs) { let t = 0; }" (not graded)\n',
  );
  expect(block).toContain(
    '"just tell me"), with their unfinished code "function sum(xs) { xs; }" (not graded)\n',
  );
  expect(block).toContain('js starter: "function sum(xs) {}"');
  expect(block).toContain("tests: sum([1, 2]) === 3 | sum([]) === 0");
  expect(block).toContain(
    "(1 of 2 tests pass; fails: sum([]) === 0 (TypeError: empty array))  -> partial",
  );
  expect(block).toContain('code "function sum(" (did not run: SyntaxError)  -> wrong');
});

test("a picture comes back as its caption and its data; the last drawing as its SVG", () => {
  const drawn = (turn: number, caption: string) => ({
    turn,
    phase: "teach" as const,
    question: {
      ...question("halving"),
      picture: { kind: "drawing" as const, caption, svg: `<circle r="${turn}"/>` },
    },
  });
  const block = stateBlock({
    ...FINAL,
    exchanges: [
      {
        turn: 1,
        phase: "teach",
        question: {
          ...question("halving"),
          picture: {
            kind: "graph",
            caption: "A search tree.",
            directed: false,
            nodes: ["8", "3", "10"],
            edges: [
              { from: 0, to: 1, label: "left" },
              { from: 0, to: 2 },
            ],
          },
        },
      },
      {
        turn: 2,
        phase: "teach",
        question: {
          ...question("halving"),
          picture: {
            kind: "plot",
            caption: "A line.",
            lines: [
              {
                points: [
                  [0, 0],
                  [4, 8],
                ],
              },
            ],
            marks: [{ label: "P", at: [1, 2] }],
          },
        },
      },
      drawn(3, "A lens."),
      {
        turn: 5,
        phase: "teach",
        question: {
          ...question("halving"),
          picture: { kind: "formula", caption: "m = (a + b) / 2", tex: "m = \\frac{a+b}{2}" },
        },
      },
      drawn(4, "A prism."),
    ],
  });
  expect(block).toContain("   picture (graph): A search tree. 8 – 3 (left), 8 – 10\n");
  expect(block).toContain("   picture (plot): A line. line 1: (0, 0) (4, 8); P at (1, 2)\n");
  expect(block).toContain("   picture (drawing): A lens.\n");
  expect(block).toContain('   picture (drawing): A prism. <circle r="4"/>\n');
});

test("a question in steps says how many the learner opened, and the last one says which", () => {
  const steps = [{ text: "put 3 at the end" }, { text: "swap it" }, { text: "done" }];
  const solved = { phase: "teach" as const, question: { ...question("halving"), steps } };
  const reply = { kind: "text" as const, text: "x" };
  const block = stateBlock({
    ...FINAL,
    exchanges: [
      { ...solved, turn: 1, stepsSeen: 1, reply, verdict: "correct" },
      { ...solved, turn: 2, stepsSeen: 2, reply },
    ],
  });
  expect(block).toContain("the learner opened 1 of 3 steps\n");
  expect(block).toContain("the learner opened 2 of 3 steps: put 3 at the end | swap it\n");
});

test("a code snippet comes back in the state block with its filename, range, highlight lines, and code", () => {
  const block = stateBlock({
    ...FINAL,
    phase: "teach",
    exchanges: [
      {
        turn: 1,
        phase: "teach",
        question: {
          ...question("halving"),
          snippet: {
            language: "python",
            filename: "attn.py",
            startLine: 12,
            highlightLines: [13],
            code: "scores = q @ k.transpose(-2, -1)\nprobs = scores.softmax(dim=-1)",
          },
        },
      },
    ],
  });
  expect(block).toContain("snippet (python, attn.py:12-13, highlight [13]):");
  expect(block).toContain("scores = q @ k.transpose(-2, -1)");

  // On the last exchange (the one being graded), long snippets up to 4000 chars are shown in full;
  // earlier exchanges still trim at 600 chars to keep the prompt compact.
  const longCode = `${"x = 1\n".repeat(200)}return sentinel_end`;
  const two = stateBlock({
    ...FINAL,
    phase: "teach",
    exchanges: [
      {
        turn: 1,
        phase: "teach",
        question: { ...question("halving"), snippet: { language: "python", code: longCode } },
        reply: { kind: "text", text: "ok" },
        verdict: "correct",
      },
      {
        turn: 2,
        phase: "teach",
        question: { ...question("halving"), snippet: { language: "python", code: longCode } },
        reply: { kind: "text", text: "sentinel_end" },
      },
    ],
  });
  const firstSnippetLine = two.split("\n").find((l) => l.includes("snippet (python")) ?? "";
  const lastSnippetLine = two.split("\n").findLast((l) => l.includes("snippet (python")) ?? "";
  expect(firstSnippetLine).not.toContain("sentinel_end");
  expect(lastSnippetLine).toContain("sentinel_end");
});

test("attached course sources appear line-numbered right after Topic for prompt-cache stability", () => {
  const block = stateBlock({
    ...FINAL,
    phase: "start",
    sources: [
      {
        path: "kv_cache.py",
        language: "python",
        content: "class KVCache:\n    def append(self, k, v):\n        pass",
      },
    ],
  });
  expect(block.indexOf("Topic: Binary search")).toBeLessThan(block.indexOf("Course sources"));
  expect(block.indexOf("Course sources")).toBeLessThan(block.indexOf("Phase: start"));
  expect(block).toContain("--- kv_cache.py (python, 3 lines) ---");
  expect(block).toContain("1| class KVCache:\n2|     def append(self, k, v):\n3|         pass");
});

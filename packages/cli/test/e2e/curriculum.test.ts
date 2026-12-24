import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { choice, Learner, PLAN } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const WIDE = { cols: 130, rows: 60 };
const DOWN = "\x1b[B";
const ESC = "\x1b";
const SUBMIT = "\x13"; // ctrl-s

function told(n: number): string {
  const input = learner.requests[n - 1]?.body.input as { content: { text: string }[] }[];
  return input.at(-1)?.content[0]?.text ?? "";
}

test("learner focuses a concept via model and --focus label, asks a ? side clarification without closing CodeBox, and exports Markdown offline", async () => {
  learner.signIn();

  // `--focus` on a brand new course fails cleanly before creating any Track.
  const badFocus = await learner.output(["learn", "Heaps", "--focus", "Insert a key"]);
  expect(badFocus.code).toBe(1);
  expect(badFocus.text).toContain("new course before it has a plan");

  const codeQ = {
    concept: "insert",
    targetLevel: 3,
    form: "apply",
    kind: "code",
    text: "Write dbl(x): return 2 * x.",
    code: {
      language: "js",
      starter: "function dbl(x) {\n  return x;\n}",
      tests: ["dbl(3) === 6", "dbl(0) === 0"],
    },
    modelAnswer: "function dbl(x) { return x * 2; }",
  };
  learner.replies.push(
    // 4-question placement
    ...PLAN.map(({ id }, i) => ({
      turn: {
        ...(i === 0 ? { plan: PLAN } : {}),
        question: choice(id, `Placement on ${id}?`, { targetLevel: 2 }),
      },
    })),
    // First teach question is a code question
    { turn: { question: codeQ } },
    // Side clarification plain-text reply (does NOT close CodeBox!)
    { text: "In JS, `*` multiplies numbers, e.g. `x * 2`." },
    // Next question after learner submits working code
    { turn: { question: choice("remove", "Which element leaves first?") } },
  );

  const lesson = learner.run(["learn", "Heaps"], WIDE);
  for (const { id } of PLAN) {
    await lesson.shows(`Placement on ${id}?`);
    lesson.say("A");
  }
  await lesson.shows("Write dbl(x): return 2 * x.", "─ JavaScript ─", "ctrl-s submit");

  // Type partial edit inside CodeBox, then leave to composer and ask a `?` side question.
  lesson.type(`${DOWN}  // wip`);
  await lesson.shows("// wip");
  lesson.type(ESC);
  await lesson.shows("q quit");
  lesson.type("\t");
  await lesson.shows("enter send");
  lesson.say("? how do I multiply in JS?");
  await lesson.shows("❯ ? how do I multiply in JS?", "multiplies numbers");
  // CodeBox is STILL mounted with the unsaved edit intact!
  expect(lesson.text()).toContain("─ JavaScript ─");
  expect(lesson.text()).toContain("// wip");

  // Re-enter CodeBox, add working implementation, and submit.
  lesson.type("\t");
  await lesson.shows("ctrl-s submit");
  lesson.type(`\x1b[B\rfunction dbl(x) { return x * 2; }${SUBMIT}`);
  await lesson.shows("✓ Right", "2 of 2 tests pass", "Which element leaves first?");
  await lesson.quit();

  // Open `tuitor model`, move down to focus concept 2 ("insert a key"), press Enter to resume focused.
  const model = learner.run(["model", "Heaps"], WIDE);
  await model.shows("All concepts (auto order)", "shape of the tree", "insert a key");
  model.type(`${DOWN}${DOWN}`);
  await model.shows("▸ insert a key");
  model.type("\r");
  await model.shows("Focus: insert a key", "Which element leaves first?");
  await model.quit();

  // Re-open with `--focus "Insert a key"` (human label with capitals): resolves cleanly to `insert`.
  const refocused = learner.run(["learn", "Heaps", "--focus", "Insert a key"], WIDE);
  await refocused.shows("Focus: insert a key", "Which element leaves first?");
  await refocused.quit();

  // Export Markdown offline with zero LLM calls.
  const beforeExport = learner.requests.length;
  const outFile = join(learner.dir, "heaps.md");
  const exported = await learner.output(["export", "Heaps", "--out", outFile]);
  expect(exported.code).toBe(0);
  expect(exported.text).toContain('exported "Heaps" to');
  expect(exported.text).toContain("zero tokens");
  expect(learner.requests).toHaveLength(beforeExport);

  const md = readFileSync(outFile, "utf8");
  expect(md).toContain("# Heaps");
  expect(md).toContain("## Skill Map");
  expect(md).toContain("Write dbl(x): return 2 * x.");
  expect(md).toContain("```js\nfunction dbl(x) { return x * 2; }\n```");

  // Verify the side question request saw the open code question + unsaved draft.
  expect(told(6)).toContain("Learner's current editor draft:");
  expect(told(6)).toContain("// wip");
}, 60_000);

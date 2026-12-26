import { afterEach, expect, test } from "bun:test";
import { CliRenderEvents } from "@opentui/core";
import { setRendererCapabilities } from "@opentui/core/testing";
import type { Exchange, Question, TrackState } from "@tuitor/schemas";
import type { DispatchClient } from "../src/client";
import { LiveDriver } from "../src/livedriver";
import { Shell, type ShellTicker } from "../src/shell";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

// The Socratic lesson on screen (spec 12 §6.6), driven by `track` ops through the live driver, with no
// daemon: the cases that no journey reaches — one whole frame, pictures with and without a terminal
// that shows real pictures, a late old state, the code editor's edge cases, and the solution steps.

const NO_TICKS: ShellTicker = { start: () => ({}), stop: () => {} };

const CONCEPTS: TrackState["concepts"] = [
  { id: "halving", label: "rule out half", level: 0, provisional: 2 },
  { id: "invariant", label: "target stays in range", level: 0 },
  { id: "bounds", label: "lo and hi updates", level: 0 },
  { id: "complexity", label: "why log n", level: 0 },
];

const Q1_QUESTION: Question = {
  concept: "halving",
  targetLevel: 2,
  form: "recall",
  kind: "free",
  text: "What does one comparison rule out?",
  modelAnswer: "half",
};

const Q1: Exchange = {
  turn: 1,
  phase: "placement",
  question: Q1_QUESTION,
};

const Q2: Exchange = {
  turn: 2,
  phase: "placement",
  question: {
    concept: "invariant",
    targetLevel: 1,
    form: "recall",
    kind: "mcq",
    text: "Where can the target be?",
    options: ["in lo..hi", "anywhere"],
    answerIndex: 0,
    modelAnswer: "in lo..hi",
  },
};

function state(exchanges: Exchange[], over: Partial<TrackState> = {}): TrackState {
  const last = exchanges.at(-1);
  return {
    track: "track:bs",
    topic: "Binary search",
    posture: "teach",
    targetLevel: 4,
    phase: exchanges.length === 0 ? "start" : "placement",
    placement: { asked: exchanges.length, length: 4 },
    final: { asked: 0, length: 5, left: [] },
    concepts: exchanges.length === 0 ? [] : CONCEPTS,
    explainAllowed: [],
    turns: exchanges.length,
    owed: last === undefined || last.reply !== undefined,
    endsIfCorrect: false,
    weakest: [],
    exchanges,
    ...over,
  };
}

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

async function lesson(client: DispatchClient = new ScriptedClient()) {
  const setup = await setupRenderer(80, 30);
  const shell = new Shell(setup.renderer, {
    input: { submit: () => {} },
    ticker: NO_TICKS,
  });
  disposers.push(() => {
    shell.destroy();
    setup.renderer.destroy();
  });
  const driver = new LiveDriver(shell, client);
  const frame = async () => {
    await setup.renderOnce();
    return setup.captureCharFrame();
  };
  return { driver, frame, shell, input: setup.mockInput };
}

test("an attach paints the map, the history and the open question, and ends the thinking line", async () => {
  const { driver, frame } = await lesson();
  driver.apply({ type: "track", state: state([]), changes: [] });
  const answered: Exchange = {
    ...Q1,
    reply: { kind: "text", text: "half of it" },
    verdict: "correct",
  };
  driver.apply({ type: "track", state: state([answered, Q2]), changes: [] });
  const f = await frame();
  expect(f).toMatch(/Binary search {2}Placement test 2\/4 +▸ target stays in range {2}───── 0\/5/);
  expect(f).toContain("┃ Placement test · rule out half");
  expect(f).toContain("┃ What does one comparison rule out?");
  expect(f).toContain("❯ half of it");
  expect(f).toContain("✓ Right");
  expect(f).toContain("Where can the target be?");
  expect(f).toContain("A  in lo..hi");
  expect(f).toContain("B  anywhere");
  expect(f).not.toContain("tutor is thinking");
  expect(f).toMatchSnapshot();
});

const TREE_QUESTION: Question = {
  ...Q1_QUESTION,
  text: "Where does 5 go?",
  picture: {
    kind: "graph",
    caption: "A search tree.",
    directed: false,
    nodes: ["8", "3", "10"],
    edges: [
      { from: 0, to: 1 },
      { from: 0, to: 2 },
    ],
  },
};

const TREE: Exchange = {
  ...Q1,
  question: TREE_QUESTION,
};

test("a question shows its picture over its text; in tmux/fallback mode a graph renders crisp Unicode box-drawing", async () => {
  const { driver, frame, shell } = await lesson();
  driver.apply({ type: "track", state: state([TREE]), changes: [] });
  let f = await frame();
  const row = (text: string | RegExp) =>
    f.split("\n").findIndex((l) => (typeof text === "string" ? l.includes(text) : text.test(l)));
  expect(row("│ 8 │")).toBeGreaterThan(row("Placement test · rule out half"));
  expect(row("├── [3]")).toBeGreaterThan(row("│ 8 │"));
  expect(row("└── [10]")).toBeGreaterThan(row("├── [3]"));
  expect(row("A search tree.")).toBeGreaterThan(row("└── [10]"));
  expect(row("Where does 5 go?")).toBe(row("A search tree.") + 2);
  // Zero blurry half-block pixel blobs in tmux/fallback mode!
  expect(f).not.toMatch(/[▀-▟]{3}/);
  // The terminal says that it shows real pictures -> switches to Kitty PNG (hides Unicode fallback).
  setRendererCapabilities(shell.renderer, { kitty_graphics: true });
  shell.renderer.emit(CliRenderEvents.CAPABILITIES);
  f = await frame();
  expect(f).toContain("A search tree.");
  expect(f).not.toContain("├── [3]");
});

test("a formula is text, and a picture in a terminal that shows real pictures", async () => {
  const { driver, frame, shell } = await lesson();
  const picture = {
    kind: "formula" as const,
    caption: "m = (a + b) / 2",
    tex: "m = \\frac{a+b}{2}",
  };
  driver.apply({
    type: "track",
    state: state([{ ...TREE, question: { ...TREE_QUESTION, picture } }]),
    changes: [],
  });
  let f = await frame();
  expect(f).toContain("m = (a + b) / 2");
  expect(f).not.toMatch(/[▀-▟]{3}/);
  setRendererCapabilities(shell.renderer, { kitty_graphics: true });
  shell.renderer.emit(CliRenderEvents.CAPABILITIES);
  f = await frame();
  expect(f).not.toContain("m = (a + b) / 2");
  const row = (text: string) => f.split("\n").findIndex((l) => l.includes(text));
  expect(row("Where does 5 go?") - row("Placement test")).toBeGreaterThanOrEqual(4);
});

test("a state older than the one on screen is dropped (no stale thinking line)", async () => {
  const { driver, frame } = await lesson();
  driver.apply({ type: "track", state: state([Q1]), changes: [] });
  driver.apply({ type: "track", state: state([]), changes: [] });
  const f = await frame();
  expect(f).not.toContain("tutor is thinking");
  expect(f).toContain("What does one comparison rule out?");
});

const STARTER = "function sum(xs) {\n  // your code\n}";
const CODE_QUESTION: Question = {
  concept: "halving",
  targetLevel: 2,
  form: "apply",
  kind: "code",
  text: "Write sum(xs).",
  code: { language: "js", starter: STARTER, tests: ["sum([1, 2]) === 3", "sum([]) === 0"] },
  modelAnswer: "function sum(xs) { return xs.reduce((a, b) => a + b, 0); }",
};
const CODE_Q: Exchange = {
  turn: 1,
  phase: "teach",
  question: CODE_QUESTION,
};

test("Backspace that empties the last line of the starter keeps the line", async () => {
  const { driver, frame, input } = await lesson(new ScriptedClient());
  driver.apply({ type: "track", state: state([CODE_Q], { phase: "teach" }), changes: [] });
  await frame();
  input.pressArrow("down");
  input.pressArrow("down");
  input.pressKey("END");
  input.pressBackspace();
  expect(driver.lesson.codeEditor?.plainText).toBe("function sum(xs) {\n  // your code\n");
  expect(driver.lesson.codeEditor?.logicalCursor).toMatchObject({ row: 2, col: 0 });
});

test("the editor's whole frame shows on a small window, also when its code wraps or grows", async () => {
  const starter = `function long(${"argument, ".repeat(12)}last) {\n  return 1;\n}`;
  const wrapped: Exchange = {
    ...CODE_Q,
    question: { ...CODE_QUESTION, code: { language: "js", starter, tests: ["long() === 2"] } },
  };
  const output = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join("\n");
  const client = new ScriptedClient([
    { method: "runCode", reply: { ok: { version: 1, ok: true, output, truncated: false } } },
  ]);
  const { driver, frame, shell, input } = await lesson(client);
  shell.renderer.resize(80, 24);
  driver.apply({ type: "track", state: state([wrapped], { phase: "teach" }), changes: [] });
  const editorRows = async () => {
    const rows = (await frame()).split("\n");
    const top = rows.findIndex((r) => r.includes("─ JavaScript ─"));
    const bottom = rows.findIndex((r, i) => i > top && r.includes("╰"));
    expect(top).toBeGreaterThan(-1);
    expect(rows.findIndex((r) => r.includes("Write code above"))).toBe(bottom + 2);
    return bottom - top - 1;
  };
  expect(await editorRows()).toBe(4);
  for (let i = 0; i < 20; i++) input.pressEnter();
  expect(await editorRows()).toBe(10);
  // The output of a run takes rows from the code, so it shows with no scrolling.
  input.pressKey("r", { ctrl: true });
  await settle();
  expect(await editorRows()).toBe(10);
  expect(await frame()).toContain("> line 5");
  shell.renderer.resize(80, 40);
  expect(await editorRows()).toBe(19);
});

test("a message during a code question takes the unfinished code with it, and the code stays on screen", async () => {
  const client = new ScriptedClient([
    { method: "answer", reply: { ok: { recorded: true } } },
    { method: "answer", reply: { ok: { recorded: true } } },
    { method: "answer", reply: { ok: { recorded: true } } },
  ]);
  const { driver, frame, input } = await lesson(client);
  driver.apply({ type: "track", state: state([CODE_Q], { phase: "teach" }), changes: [] });
  await frame();
  // Nothing written yet: the message goes alone.
  await driver.lesson.submit("what is xs?");
  expect(client.last("answer")?.params).toEqual({ kind: "text", text: "what is xs?", turn: 1 });
  input.pressKey("END");
  await input.typeText(" let t = 0;");
  const draft = "function sum(xs) { let t = 0;\n  // your code\n}";
  await driver.lesson.tellMe();
  expect(client.last("answer")?.params).toEqual({ kind: "tellMe", draft, turn: 1 });
  await driver.lesson.submit("how do I loop?");
  expect(client.last("answer")?.params).toEqual({
    kind: "text",
    text: "how do I loop?",
    draft,
    turn: 1,
  });

  const asked: Exchange = { ...CODE_Q, reply: { kind: "text", text: "how do I loop?", draft } };
  driver.apply({ type: "track", state: state([asked], { phase: "teach" }), changes: [] });
  expect(driver.lesson.codeEditor).toBeUndefined();
  const shown = (await frame()).split("\n").map((row) => row.slice(1).trimEnd());
  expect(shown.join("\n")).toContain(
    [
      "❯ how do I loop?",
      "  Your code (not submitted, so not graded):",
      "  function sum(xs) { let t = 0;",
      "    // your code",
      "  }",
    ].join("\n"),
  );
});

// Another window on the course answered first. The daemon pushed the new state to every window when that
// answer was written, so the push comes before the refusal of this answer on the same connection.
test("an answer to a question that is not open any more: the screen shows the open one and keeps the code", async () => {
  const refusal = { refused: "answer", reason: "the open question is another one", permitted: [] };
  const replied: Exchange = { ...CODE_Q, reply: { kind: "tellMe" } };
  const scripted = new ScriptedClient([{ method: "answer", reply: { refusal } }]);
  const { driver, frame, input } = await lesson({
    call: (call) => {
      const pushed = state([replied, Q2], { phase: "teach" });
      if (call.method === "answer") driver.apply({ type: "track", state: pushed, changes: [] });
      return scripted.call(call);
    },
  });
  driver.apply({ type: "track", state: state([CODE_Q], { phase: "teach" }), changes: [] });
  await frame();
  input.pressKey("END");
  await input.typeText(" let t = 0;");
  input.pressKey("s", { ctrl: true });
  await settle();
  expect(driver.lesson.codeEditor).toBeUndefined();
  const f = await frame();
  const at = (needle: string) => f.indexOf(needle);
  expect(at("Not sent: the open question is another one")).toBeGreaterThan(-1);
  expect(at("Where can the target be?")).toBeLessThan(at("Not sent"));
  expect(at("Your code (not submitted, so not graded):")).toBeGreaterThan(at("Not sent"));
  expect(at("function sum(xs) { let t = 0;")).toBeGreaterThan(-1);
});

test("a quit keeps the code that the daemon does not have yet; the editor opens with kept code", async () => {
  const saved = { method: "saveDraft", reply: { ok: { turn: 1 } } };
  const client = new ScriptedClient([saved, saved]);
  const { driver, frame, input } = await lesson(client);
  driver.apply({ type: "track", state: state([CODE_Q], { phase: "teach" }), changes: [] });
  await frame();
  await driver.lesson.keepDraft();
  expect(client.count("saveDraft")).toBe(0);
  input.pressKey("END");
  await input.typeText(" let t = 0;");
  const draft = "function sum(xs) { let t = 0;\n  // your code\n}";
  await driver.lesson.keepDraft();
  expect(client.last("saveDraft")?.params).toEqual({ turn: 1, code: draft });

  const next = await lesson(client);
  const kept: Exchange = { ...CODE_Q, draft };
  next.driver.apply({ type: "track", state: state([kept], { phase: "teach" }), changes: [] });
  expect(next.driver.lesson.codeEditor?.plainText).toBe(draft);
  await next.driver.lesson.keepDraft();
  expect(client.count("saveDraft")).toBe(1);
  // Back at the starter there is nothing to keep, so the daemon drops what it had.
  next.driver.lesson.codeEditor?.setText(STARTER);
  await next.driver.lesson.keepDraft();
  expect(client.last("saveDraft")?.params).toEqual({ turn: 1 });
});

test("a quit says why the code was not kept", async () => {
  const refusal = {
    refused: "saveDraft",
    reason: "question 1 is not the open question",
    permitted: [],
  };
  const client = new ScriptedClient([{ method: "saveDraft", reply: { refusal } }]);
  const { driver, frame, input } = await lesson(client);
  driver.apply({ type: "track", state: state([CODE_Q], { phase: "teach" }), changes: [] });
  await frame();
  await input.typeText("x");
  await expect(driver.lesson.keepDraft()).rejects.toThrow("question 1 is not the open question");
});

const PROBLEM: Exchange = {
  turn: 1,
  phase: "teach",
  stepsAllowed: 2,
  question: {
    ...Q1_QUESTION,
    text: "Insert 3 into the heap. What is the array?",
    steps: [{ text: "Put 3 at the end." }, { text: "Swap 3 and 9." }, { text: "Swap 3 and 5." }],
    modelAnswer: "[2, 3, 4]",
  },
};

test("Enter pressed again on the sent answer opens no step", async () => {
  const client = new ScriptedClient([{ method: "answer", reply: { ok: { recorded: true } } }]);
  const { driver } = await lesson(client);
  driver.apply({ type: "track", state: state([PROBLEM], { phase: "teach" }), changes: [] });
  const sent = driver.lesson.submit("[2, 3, 4]");
  await driver.lesson.nextStep();
  await sent;
  expect(client.count("showStep")).toBe(0);
});

test("the other steps show after a right answer or just tell me, and not after a miss", async () => {
  const reply = { kind: "text" as const, text: "x" };
  const shown = async (over: Partial<Exchange>) => {
    const { driver, frame } = await lesson();
    const exchange = { ...PROBLEM, stepsSeen: 1, ...over };
    driver.apply({ type: "track", state: state([exchange], { phase: "teach" }), changes: [] });
    const f = await frame();
    return [1, 2, 3].filter((n) => f.includes(`Step ${n} of 3`));
  };
  expect(await shown({ reply, verdict: "correct" })).toEqual([1, 2, 3]);
  expect(await shown({ reply: { kind: "tellMe" } })).toEqual([1, 2, 3]);
  expect(await shown({ reply, verdict: "wrong" })).toEqual([1]);
  expect(await shown({ reply })).toEqual([1]);
});

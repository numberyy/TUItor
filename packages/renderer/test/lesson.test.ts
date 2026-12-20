import { afterEach, expect, test } from "bun:test";
import { CliRenderEvents } from "@opentui/core";
import { setRendererCapabilities } from "@opentui/core/testing";
import type { Exchange, TrackState } from "@tuitor/schemas";
import { LiveDriver } from "../src/livedriver";
import { Shell, type ShellTicker } from "../src/shell";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

// The Socratic lesson on screen (spec 12 §6.6), driven by `track` and `text` ops through the live
// driver, with no daemon: the skill map, the exchanges as transcript lines, the thinking line
// from `owed`, and the composer's `answer` calls.

const NO_TICKS: ShellTicker = { start: () => ({}), stop: () => {} };

const CONCEPTS: TrackState["concepts"] = [
  { id: "halving", label: "rule out half", level: 0, provisional: 2 },
  { id: "invariant", label: "target stays in range", level: 0 },
  { id: "bounds", label: "lo and hi updates", level: 0 },
  { id: "complexity", label: "why log n", level: 0 },
];

const Q1: Exchange = {
  turn: 1,
  phase: "placement",
  question: {
    concept: "halving",
    targetLevel: 2,
    form: "recall",
    kind: "free",
    text: "What does one comparison rule out?",
    modelAnswer: "half",
  },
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

async function lesson(client = new ScriptedClient(), width = 80) {
  const setup = await setupRenderer(width, 30);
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
  return { driver, client, frame, shell, input: setup.mockInput };
}

test("a fresh Track says what comes next, with the thinking line: no map, no question", async () => {
  const { driver, frame } = await lesson();
  driver.apply({ type: "track", state: state([]), changes: [] });
  const f = await frame();
  expect(f).toContain("tutor is thinking");
  expect(f).toContain("The tutor plans your course");
  expect(f).toContain("or type `just tell me` if you do not know.");
  expect(f).not.toContain("Placement test");
});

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

test("a wide window shows the whole skill map beside the transcript, with the open Concept marked", async () => {
  const { driver, frame } = await lesson(new ScriptedClient(), 120);
  driver.apply({ type: "track", state: state([Q1]), changes: [] });
  const f = await frame();
  expect(f).toContain("Placement test 1/4 · target level 4");
  expect(f).toMatch(/▸ rule out half {10}━━─── 2\?/);
  expect(f).toMatch(/ {2}why log n {14}───── 0\/5/);
  expect(f).toMatchSnapshot();
});

test("a teaching question says its Concept and what its Level asks; a re-test says it is one", async () => {
  const { driver, frame } = await lesson();
  const teach: Exchange = { ...Q1, phase: "teach", explain: "One step halves `lo..hi`." };
  const retest: Exchange = { ...Q2, phase: "teach", retestOf: 1 };
  driver.apply({ type: "track", state: state([teach], { phase: "teach" }), changes: [] });
  expect(await frame()).toContain("rule out half · level 2: explain it in your own words");
  expect(await frame()).toContain("One step halves `lo..hi`.");
  const answered: Exchange = { ...teach, reply: { kind: "tellMe" } };
  driver.apply({
    type: "track",
    state: state([answered, retest], { phase: "teach" }),
    changes: [],
  });
  expect(await frame()).toContain("A question from earlier (re-test) · target stays in range");
});

const TREE: Exchange = {
  ...Q1,
  question: {
    ...Q1.question,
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
  },
};

test("a question shows its picture over its text; without real pictures the caption says the data", async () => {
  const { driver, frame, shell } = await lesson();
  driver.apply({ type: "track", state: state([TREE]), changes: [] });
  let f = await frame();
  for (let i = 0; i < 200 && !/[▀-▟]{3}/.test(f); i++) {
    await Bun.sleep(5);
    f = await frame();
  }
  const row = (text: string | RegExp) => f.split("\n").findIndex((l) => l.search(text) >= 0);
  expect(row(/[▀-▟]{3}/)).toBeGreaterThan(row("Placement test · rule out half"));
  expect(row("A search tree. 8 – 3, 8 – 10")).toBeGreaterThan(row(/[▀-▟]{3}/));
  expect(row("Where does 5 go?")).toBe(row("A search tree.") + 2);
  // The terminal says that it shows real pictures.
  setRendererCapabilities(shell.renderer, { kitty_graphics: true });
  shell.renderer.emit(CliRenderEvents.CAPABILITIES);
  f = await frame();
  expect(f).toContain("A search tree.");
  expect(f).not.toContain("8 – 3");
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
    state: state([{ ...TREE, question: { ...TREE.question, picture } }]),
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

test("pushes print each line once, in order: reply, verdict, level change, next question", async () => {
  const { driver, frame } = await lesson();
  driver.apply({ type: "track", state: state([Q1]), changes: [] });
  const replied: Exchange = { ...Q1, reply: { kind: "text", text: "half" } };
  driver.apply({ type: "track", state: state([replied]), changes: [] });
  driver.apply({
    type: "track",
    state: state([{ ...replied, verdict: "correct" }, Q2]),
    changes: [{ concept: "halving", label: "rule out half", from: "0", to: "2?" }],
  });
  const f = await frame();
  const at = (needle: string) => f.indexOf(needle);
  expect(f.match(/❯ half/g)?.length).toBe(1);
  expect(f.match(/What does one comparison/g)?.length).toBe(1);
  expect(at("❯ half")).toBeLessThan(at("✓ Right"));
  expect(at("✓ Right")).toBeLessThan(at("▲ rule out half: level 0 → 2?"));
  expect(at("▲ rule out half: level 0 → 2?")).toBeLessThan(at("Where can the target be?"));
});

test("a state older than the one on screen is dropped (no stale thinking line)", async () => {
  const { driver, frame } = await lesson();
  driver.apply({ type: "track", state: state([Q1]), changes: [] });
  driver.apply({ type: "track", state: state([]), changes: [] });
  const f = await frame();
  expect(f).not.toContain("tutor is thinking");
  expect(f).toContain("What does one comparison rule out?");
});

test("the composer sends answers; 'just tell me' is a tellMe; 'show progress' prints the map", async () => {
  const client = new ScriptedClient([{ method: "answer", reply: { ok: { recorded: true } } }]);
  const { driver, frame } = await lesson(client);
  driver.apply({ type: "track", state: state([Q1]), changes: [] });
  await driver.lesson.submit("half the range");
  expect(client.last("answer")?.params).toEqual({ kind: "text", text: "half the range" });
  await driver.lesson.submit("Just tell me");
  expect(client.last("answer")?.params).toEqual({ kind: "tellMe" });
  driver.lesson.submit("show progress");
  expect(client.count("answer")).toBe(2);
  const f = await frame();
  expect(f).toContain("Placement test 1/4 · target level 4");
  expect(f).toContain("why log n");
});

test("a new question takes focus back to the composer from the neutral state", async () => {
  const { driver, shell } = await lesson();
  driver.apply({ type: "track", state: state([Q1]), changes: [] });
  shell.input?.blur();
  const answered: Exchange = { ...Q1, reply: { kind: "tellMe" } };
  driver.apply({ type: "track", state: state([answered]), changes: [] });
  shell.input?.blur();
  driver.apply({ type: "track", state: state([answered, Q2]), changes: [] });
  expect(shell.input?.focused).toBe(true);
});

test("a reply the daemon does not record says so and shows the tutor is asked to go on", async () => {
  const client = new ScriptedClient([{ method: "answer", reply: { ok: { recorded: false } } }]);
  const { driver, frame } = await lesson(client);
  driver.apply({
    type: "track",
    state: state([{ ...Q1, reply: { kind: "tellMe" } }]),
    changes: [],
  });
  await driver.lesson.submit("hello?");
  await settle();
  const f = await frame();
  expect(f).toContain('"hello?" was not taken as an answer');
  expect(f).toContain("tutor is thinking");
});

test("an ask sitting echoes the question, and the tutor's text answer ends the thinking line", async () => {
  const client = new ScriptedClient([{ method: "answer", reply: { ok: { recorded: false } } }]);
  const { driver, frame } = await lesson(client);
  driver.apply({ type: "track", state: state([], { posture: "answer" }), changes: [] });
  await driver.lesson.submit("what is big-O of binary search?");
  let f = await frame();
  expect(f).toContain("❯ what is big-O of binary search?");
  expect(f).toContain("Quick question  nothing is recorded");
  expect(f).toContain("tutor is thinking");
  expect(f).not.toContain("was not taken as an answer");
  driver.apply({ type: "text", text: "O(log n): each step halves the range." });
  f = await frame();
  expect(f).toContain("┃ O(log n): each step halves the range.");
  expect(f).not.toContain("tutor is thinking");
});

const STARTER = "function sum(xs) {\n  // your code\n}";
const CODE_Q: Exchange = {
  turn: 1,
  phase: "teach",
  question: {
    concept: "halving",
    targetLevel: 2,
    form: "apply",
    kind: "code",
    text: "Write sum(xs).",
    code: { language: "js", starter: STARTER, tests: ["sum([1, 2]) === 3", "sum([]) === 0"] },
    modelAnswer: "function sum(xs) { return xs.reduce((a, b) => a + b, 0); }",
  },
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
    question: { ...CODE_Q.question, code: { language: "js", starter, tests: ["long() === 2"] } },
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
    expect(rows.findIndex((r) => r.includes("Write your code above"))).toBe(bottom + 2);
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

test("a code question opens its editor: ctrl-r runs the code, ctrl-s sends it, the reply shows the tests", async () => {
  const client = new ScriptedClient([
    {
      method: "runCode",
      reply: {
        ok: {
          version: 1,
          ok: true,
          output: "printed 3",
          truncated: false,
        },
      },
    },
    { method: "answer", reply: { ok: { recorded: true } } },
  ]);
  const { driver, frame, input } = await lesson(client);
  driver.apply({ type: "track", state: state([CODE_Q], { phase: "teach" }), changes: [] });
  let f = await frame();
  expect(f).toContain("┃ Write sum(xs).");
  expect(f).toContain("The app runs these tests on your code:");
  expect(f).toContain("sum([]) === 0");
  expect(f).toContain("─ JavaScript ─");
  expect(f).toContain("ctrl-s submit   ctrl-r run   tab leave");
  expect(f).toContain("function sum(xs) {");
  // The editor has focus, and the lesson's Tab target is its textarea.
  expect(driver.active()).toBe(driver.lesson.codeEditor);
  expect(driver.lesson.codeEditor?.focused).toBe(true);
  // End goes to the end of the line, not of the whole code, and stays there; Home likewise.
  input.pressKey("END");
  input.pressKey("END");
  expect(driver.lesson.codeEditor?.logicalCursor).toMatchObject({ row: 0, col: 18 });
  input.pressArrow("down");
  input.pressKey("HOME");
  input.pressKey("HOME");
  expect(driver.lesson.codeEditor?.logicalCursor).toMatchObject({ row: 1, col: 0 });
  input.pressKey("r", { ctrl: true });
  await settle();
  expect(client.last("runCode")?.params).toEqual({ source: STARTER, language: "js" });
  f = await frame();
  expect(f).toContain("> printed 3");
  input.pressKey("s", { ctrl: true });
  await settle();
  expect(client.last("answer")?.params).toEqual({ kind: "code", code: STARTER });
  const answered: Exchange = {
    ...CODE_Q,
    reply: { kind: "code", code: STARTER, run: { passed: [true, false] } },
    verdict: "partial",
  };
  driver.apply({ type: "track", state: state([answered], { phase: "teach" }), changes: [] });
  f = await frame();
  expect(f).toContain("~ Partly right");
  expect(f).toContain("1 of 2 tests pass");
  expect(f).toContain("✗ sum([]) === 0");
  expect(f).not.toContain("ctrl-s submit");
  expect(driver.lesson.codeEditor).toBeUndefined();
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
  expect(client.last("answer")?.params).toEqual({ kind: "text", text: "what is xs?" });
  input.pressKey("END");
  await input.typeText(" let t = 0;");
  const draft = "function sum(xs) { let t = 0;\n  // your code\n}";
  await driver.lesson.tellMe();
  expect(client.last("answer")?.params).toEqual({ kind: "tellMe", draft });
  await driver.lesson.submit("how do I loop?");
  expect(client.last("answer")?.params).toEqual({ kind: "text", text: "how do I loop?", draft });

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
    ...Q1.question,
    text: "Insert 3 into the heap. What is the array?",
    steps: [{ text: "Put 3 at the end." }, { text: "Swap 3 and 9." }, { text: "Swap 3 and 5." }],
    modelAnswer: "[2, 3, 4]",
  },
};

test("Enter with no text opens the next step below the question, and the rest is for the learner", async () => {
  const client = new ScriptedClient();
  const { driver, frame } = await lesson(client);
  const show = (over: Partial<Exchange>) =>
    driver.apply({
      type: "track",
      state: state([{ ...PROBLEM, ...over }], { phase: "teach" }),
      changes: [],
    });
  show({});
  let f = await frame();
  expect(f).toContain("press enter for step 1 of 3");
  expect(f).not.toContain("Put 3 at the end.");
  await driver.lesson.nextStep();
  expect(client.last("showStep")?.params).toEqual({ turn: 1, step: 1 });

  show({ stepsSeen: 1 });
  f = await frame();
  expect(f).toContain("Step 1 of 3  Put 3 at the end.");
  expect(f).toContain("press enter for step 2 of 3");
  show({ stepsSeen: 2 });
  f = await frame();
  expect(f.match(/Step 1 of 3/g)).toHaveLength(1);
  expect(f).toContain("Step 2 of 3  Swap 3 and 9.");
  expect(f).not.toContain("Swap 3 and 5.");
  expect(f).toContain("You do the rest.");
  // A resume paints the steps the same way.
  const resumed = await lesson();
  const exchange = { ...PROBLEM, stepsSeen: 2 };
  resumed.driver.apply({
    type: "track",
    state: state([exchange], { phase: "teach" }),
    changes: [],
  });
  expect(await resumed.frame()).toBe(f);
  await driver.lesson.nextStep();
  expect(client.count("showStep")).toBe(1);
});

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

test("a step that cannot open says why", async () => {
  const refused = {
    refused: "showStep",
    reason: "question 1 is not the open question",
    permitted: [],
  };
  const client = new ScriptedClient([{ method: "showStep", reply: { refusal: refused } }]);
  const { driver, frame } = await lesson(client);
  driver.apply({ type: "track", state: state([PROBLEM], { phase: "teach" }), changes: [] });
  await driver.lesson.nextStep();
  expect(await frame()).toContain("No step opened: question 1 is not the open question");
});

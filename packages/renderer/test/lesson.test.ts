import { afterEach, expect, test } from "bun:test";
import type { Exchange, TrackState } from "@tuitor/schemas";
import { LiveDriver } from "../src/livedriver";
import { Shell, type ShellTicker } from "../src/shell";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

// The Socratic lesson on screen (spec 12 §6.6), driven by `track` and `text` ops through the live
// driver, with no daemon: the skill map on top, the exchanges as transcript lines, the thinking line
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

async function lesson(client = new ScriptedClient()) {
  const setup = await setupRenderer(80, 30);
  const shell = new Shell(setup.renderer, {
    mode: "alternate-screen",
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

test("a fresh Track shows only the thinking line: no map, no question", async () => {
  const { driver, frame } = await lesson();
  driver.apply({ type: "track", state: state([]), changes: [] });
  const f = await frame();
  expect(f).toContain("tutor is thinking");
  expect(f).not.toContain("Binary search ·");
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
  expect(f).toContain("Binary search · placement 2/4 · target 4");
  expect(f).toContain("rule out half");
  expect(f).toContain("2?");
  expect(f).toContain("tutor › What does one comparison rule out?");
  expect(f).toContain("you   › half of it");
  expect(f).toContain("✓ right");
  expect(f).toContain("Where can the target be?");
  expect(f).toContain("A) in lo..hi");
  expect(f).toContain("B) anywhere");
  expect(f).toContain("◀ now");
  expect(f).not.toContain("tutor is thinking");
  expect(f).toMatchSnapshot();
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
  expect(f.match(/you {3}› half/g)?.length).toBe(1);
  expect(f.match(/What does one comparison/g)?.length).toBe(1);
  expect(at("you   › half")).toBeLessThan(at("✓ right"));
  expect(at("✓ right")).toBeLessThan(at("▲ rule out half: level 0 → 2?"));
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
  expect(f).toContain("progress · placement 1/4 · target 4");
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
  expect(f).toContain("you   › what is big-O of binary search?");
  expect(f).toContain("tutor is thinking");
  expect(f).not.toContain("was not taken as an answer");
  driver.apply({ type: "text", text: "O(log n): each step halves the range." });
  f = await frame();
  expect(f).toContain("tutor › O(log n): each step halves the range.");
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
  expect(f).toContain("tutor › Write sum(xs).");
  expect(f).toContain("tests the app runs on your code:");
  expect(f).toContain("sum([]) === 0");
  expect(f).toContain("JavaScript · ctrl-s submit · ctrl-r run");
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
  expect(f).toContain("~ partly right");
  expect(f).toContain("1 of 2 tests pass");
  expect(f).toContain("✗ sum([]) === 0");
  expect(f).not.toContain("ctrl-s submit");
  expect(driver.lesson.codeEditor).toBeUndefined();
});

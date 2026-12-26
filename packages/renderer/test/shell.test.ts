import { afterEach, expect, test } from "bun:test";
import { BoxRenderable, RGBA, TextRenderable } from "@opentui/core";
import { Shell, type ShellOptions, type ShellTicker } from "../src/shell";
import { muted as plain, prose, theme } from "../src/theme";
import { setupRenderer } from "./helpers";

// Shell tests for what no journey reads: the header with no sidebar on a wide window, the colors, the
// mouse wheel, clicks outside the composer, the thinking line and the notice line. Layout assertions
// read row indexes out of captureCharFrame (geometry is the point here).

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

async function shellOf(width: number, height: number, options: ShellOptions = {}) {
  const setup = await setupRenderer(width, height);
  const shell = new Shell(setup.renderer, options);
  disposers.push(() => {
    shell.destroy();
    setup.renderer.destroy();
  });
  const frame = async () => {
    await setup.renderOnce();
    return setup.captureCharFrame();
  };
  return { ...setup, shell, frame };
}

const withInput: ShellOptions = { input: { submit: () => {} } };

function lines(renderer: ConstructorParameters<typeof BoxRenderable>[0], rows: string[]) {
  const box = new BoxRenderable(renderer, { flexDirection: "column", width: "100%" });
  for (const row of rows) {
    box.add(new TextRenderable(renderer, { content: row, width: "100%", flexShrink: 0 }));
  }
  return box;
}

// The row index of the first frame line containing `needle`, or -1.
function rowOf(frame: string, needle: string): number {
  return frame.split("\n").findIndex((l) => l.includes(needle));
}

test("the header shows on top; a wide window shows the sidebar in its place", async () => {
  const { renderer, shell, frame } = await shellOf(70, 20);
  shell.printLine(plain("lesson body"));
  shell.setHeading(lines(renderer, ["OLD-HEADER"]), lines(renderer, ["OLD-ROW"]));
  shell.setHeading(lines(renderer, ["HEADER"]), lines(renderer, ["ROW-ONE", "ROW-TWO"]));
  let f = await frame();
  expect(rowOf(f, "HEADER")).toBe(0);
  expect(rowOf(f, "HEADER")).toBeLessThan(rowOf(f, "lesson body"));
  expect(f).not.toContain("ROW-ONE");
  renderer.resize(130, 20);
  f = await frame();
  expect(f).toContain("ROW-TWO");
  expect(f).toContain("lesson body");
  expect(f).not.toContain("HEADER");
  expect(f).not.toContain("OLD");
  shell.setHeading(lines(renderer, ["HEADER"]));
  f = await frame();
  expect(f).toContain("HEADER");
  expect(f).not.toContain("ROW-TWO");
});

test("the shell paints its own background, so a light terminal shows the same contrast", async () => {
  const { frame, captureSpans } = await shellOf(130, 20, withInput);
  await frame();
  const painted = captureSpans().lines.flatMap((l) => l.spans.map((s) => s.bg.toInts().join()));
  expect(new Set(painted)).toEqual(new Set([RGBA.fromHex(theme.bg).toInts().join()]));
});

test("an answered question is no longer bright: its bar dims and its text is not bold", async () => {
  const { shell, frame, captureSpans } = await shellOf(50, 12);
  const block = shell.printBlock([prose("What is `lo`?", true)], true);
  const look = async () => {
    await frame();
    const spans = captureSpans().lines.flatMap((l) => l.spans);
    const bar = spans.find((s) => s.text.includes("┃"));
    const text = spans.find((s) => s.text.includes("What is"));
    return { bar: bar?.fg.toInts().join(), bold: text?.attributes };
  };
  expect(await look()).toEqual({ bar: RGBA.fromHex(theme.accent).toInts().join(), bold: 1 });
  expect(await frame()).toContain("What is `lo`?");
  block.settle();
  expect(await look()).toEqual({ bar: RGBA.fromHex(theme.border).toInts().join(), bold: 0 });
});

// --- the transcript reads bottom-up like a chat ------------------------------------------------

test("the mouse wheel scrolls the transcript back, and the bottom follows new lines again", async () => {
  const { shell, frame, mockMouse } = await shellOf(60, 12, withInput);
  for (let i = 0; i < 30; i++) shell.printLine(plain(`chat-line-${i}.`));
  await frame();
  for (let i = 0; i < 5; i++) await mockMouse.scroll(5, 5, "up");
  const back = await frame();
  expect(back).not.toContain("chat-line-29.");
  // A line that arrives while the learner reads back does not move the view.
  shell.printLine(plain("chat-line-30."));
  expect(rowOf(await frame(), "chat-line-20.")).toBe(rowOf(back, "chat-line-20."));
  for (let i = 0; i < 20; i++) await mockMouse.scroll(5, 5, "down");
  expect(await frame()).toContain("chat-line-30.");
  shell.printLine(plain("chat-line-31."));
  expect(await frame()).toContain("chat-line-31.");
});

// Without the focus on the composer, the first letters of an answer are commands (give up, quit).
test("a click outside the composer leaves the focus on it", async () => {
  const { renderer, mockMouse, shell, frame } = await shellOf(130, 24, withInput);
  shell.setHeading(lines(renderer, ["HEADER"]), lines(renderer, ["SIDEBAR"]));
  shell.printLine(plain("TRANSCRIPT"));
  shell.mountFocus(lines(renderer, ["STAGE"]));
  shell.focusInput();
  const rows = (await frame()).split("\n");
  for (const text of ["TRANSCRIPT", "STAGE", "SIDEBAR"]) {
    const y = rows.findIndex((row) => row.includes(text));
    await mockMouse.click(rows[y]?.indexOf(text) ?? 0, y);
    expect(shell.input?.focused).toBe(true);
  }
});

// --- the thinking line counts elapsed seconds (legible wait) -----------------------------------

// A controllable ticker: capture the ~1s refresh callback so the test fires it by hand (no real
// sleep), and record stops so the leak assertions can prove the interval was cleared.
function fakeTicker() {
  const state = { fn: undefined as (() => void) | undefined, stops: 0 };
  const ticker: ShellTicker = {
    start(fn) {
      state.fn = fn;
      return {};
    },
    stop() {
      state.fn = undefined;
      state.stops += 1;
    },
  };
  return { ticker, tick: () => state.fn?.(), state, running: () => state.fn !== undefined };
}

test("the thinking line shows elapsed seconds from an injected clock, ticking up on refresh", async () => {
  let now = 1_000_000;
  const t = fakeTicker();
  const { shell, frame } = await shellOf(64, 14, { clock: () => now, ticker: t.ticker });
  shell.setThinking(true);
  expect(await frame()).toContain("thinking… 0s");
  expect(t.running()).toBe(true);
  now += 5_000;
  t.tick();
  expect(await frame()).toContain("thinking… 5s");
  shell.setThinking(false);
  expect(await frame()).not.toContain("thinking");
  expect(t.running()).toBe(false);
  expect(t.state.stops).toBe(1);
});

test("showNotice clears the thinking line and shows the notice", async () => {
  const { shell, frame } = await shellOf(72, 14, { ticker: fakeTicker().ticker });
  shell.setThinking(true);
  expect(await frame()).toContain("thinking");
  shell.showNotice("The tutor stopped unexpectedly — run tuitor doctor.", "error");
  const f = await frame();
  expect(f).not.toContain("thinking");
  expect(f).toContain("tutor stopped unexpectedly");
});

test("full-width layout spans wide terminals, Ctrl+B toggles the right rail, and streaming renders fenced code then clears cleanly", async () => {
  const { renderer, shell, frame } = await shellOf(180, 20, {
    ...withInput,
    ticker: fakeTicker().ticker,
  });
  shell.setHeading(lines(renderer, ["HEADER"]), lines(renderer, ["RAIL-ITEM"]));
  let f = await frame();
  // Sidebar sits near the right edge of a 180-col terminal (no centered 142-col gutter trap!).
  const railRow = f.split("\n").find((l) => l.includes("RAIL-ITEM")) ?? "";
  expect(railRow.indexOf("RAIL-ITEM")).toBeGreaterThan(130);
  expect(f).toContain("ctrl-b panel");

  // Ctrl+B toggles sidebar off -> header returns and main canvas expands to 100%.
  expect(shell.toggleSidebar()).toBe(false);
  f = await frame();
  expect(f).not.toContain("RAIL-ITEM");
  expect(f).toContain("HEADER");
  expect(shell.toggleSidebar()).toBe(true);
  f = await frame();
  expect(f).toContain("RAIL-ITEM");

  // Ephemeral streaming preview renders prose + highlighted fenced code, updates status, and clears without ghost text.
  shell.setThinkingStatus("Building diagram…");
  expect(await frame()).toContain("Building diagram… 0s");
  shell.appendStream("s1", "Here is paged lookup:\n```python\nblock = tok // 16\n```");
  f = await frame();
  expect(f).toContain("Here is paged lookup:");
  expect(f).toContain("block = tok // 16");
  shell.clearStream("s1");
  f = await frame();
  expect(f).not.toContain("Here is paged lookup:");
});

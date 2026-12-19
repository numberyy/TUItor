import { afterEach, expect, test } from "bun:test";
import { BoxRenderable, TextRenderable } from "@opentui/core";
import { muted as plain } from "../src/lesson";
import { Shell, type ShellOptions, type ShellTicker } from "../src/shell";
import { setupRenderer } from "./helpers";

// Shell tests: the screen modes, the status bar, the panel on top, the bounded stage for the code
// editor, the bottom-up transcript, the thinking line and the notice line. Layout assertions read
// row indexes out of captureCharFrame (geometry is the point here).

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

async function shellOf(width: number, height: number, options: ShellOptions = {}) {
  const setup = await setupRenderer(width, height);
  const shell = new Shell(setup.renderer, { mode: "alternate-screen", ...options });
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

function panelBox(renderer: ConstructorParameters<typeof BoxRenderable>[0], rows: string[]) {
  const box = new BoxRenderable(renderer, { border: true, title: "map", flexDirection: "column" });
  for (const row of rows) box.add(new TextRenderable(renderer, { content: row }));
  return box;
}

// The row index of the first frame line containing `needle`, or -1.
function rowOf(frame: string, needle: string): number {
  return frame.split("\n").findIndex((l) => l.includes(needle));
}

test("split-footer is the default screen mode; alternate-screen is one flag away", async () => {
  const a = await setupRenderer(40, 12);
  const b = await setupRenderer(40, 12);
  disposers.push(
    () => a.renderer.destroy(),
    () => b.renderer.destroy(),
  );
  new Shell(a.renderer);
  new Shell(b.renderer, { mode: "alternate-screen" });
  expect(a.renderer.screenMode).toBe("split-footer");
  expect(b.renderer.screenMode).toBe("alternate-screen");
});

test("setStatusBar replaces the footer's content", async () => {
  const { renderer, shell, frame } = await shellOf(50, 10);
  shell.setStatusBar(lines(renderer, ["OLD-BAR"]));
  shell.setStatusBar(lines(renderer, ["NEW-BAR"]));
  const f = await frame();
  expect(f).toContain("NEW-BAR");
  expect(f).not.toContain("OLD-BAR");
});

test("setPanel shows its content on top, above the transcript", async () => {
  const { renderer, shell, frame } = await shellOf(70, 20);
  shell.printLine(plain("lesson body"));
  shell.setPanel(panelBox(renderer, ["ROW-ONE", "ROW-TWO"]));
  const f = await frame();
  expect(f.indexOf("ROW-ONE")).toBeLessThan(f.indexOf("lesson body"));
  expect(f).toContain("ROW-TWO");
});

test("a later setPanel replaces the content in place; setPanel(undefined) collapses it", async () => {
  const { renderer, shell, frame } = await shellOf(70, 20);
  shell.setPanel(panelBox(renderer, ["OLD-ROW"]));
  await frame();
  shell.setPanel(panelBox(renderer, ["NEW-ROW"]));
  const f = await frame();
  expect(f).not.toContain("OLD-ROW");
  expect(f.match(/NEW-ROW/g)?.length).toBe(1);
  shell.setPanel(undefined);
  expect(await frame()).not.toContain("NEW-ROW");
});

// --- the stage: the code editor's bounded region above the input ----------------------------

test("a stage activity shows without hiding the transcript or the input", async () => {
  const { renderer, shell, frame } = await shellOf(50, 16, withInput);
  shell.printLine(plain("TRANSCRIPT-LINE"));
  shell.mountFocus(lines(renderer, ["STAGE-ACTIVITY"]));
  const f = await frame();
  expect(f).toContain("STAGE-ACTIVITY");
  expect(f).toContain("TRANSCRIPT-LINE");
  expect(f).toContain("type your answer");
});

test("unmount clears the stage; a second mount replaces the first (a takeover, not a stack)", async () => {
  const { renderer, shell, frame } = await shellOf(50, 16);
  shell.mountFocus(lines(renderer, ["FIRST-SIM"]));
  expect(await frame()).toContain("FIRST-SIM");
  const second = shell.mountFocus(lines(renderer, ["SECOND-SIM"]));
  let f = await frame();
  expect(f).toContain("SECOND-SIM");
  expect(f).not.toContain("FIRST-SIM");
  shell.unmount("not-the-stage-activity");
  expect(await frame()).toContain("SECOND-SIM");
  shell.unmount(second.id);
  f = await frame();
  expect(f).not.toContain("SECOND-SIM");
});

test("a tall activity is bounded to the stage — it does not fill the whole screen", async () => {
  const { renderer, shell, frame } = await shellOf(60, 24, withInput);
  shell.mountFocus(
    lines(
      renderer,
      Array.from({ length: 60 }, (_, i) => `line-${i}`),
    ),
  );
  const f = await frame();
  // The stage is clamped to ≈13 of the 24 rows and scrolls within: the top shows, the far end is
  // scrolled off, and the always-visible input survives below the bounded stage.
  expect(f).toContain("line-0");
  expect(f).not.toContain("line-59");
  expect(f).toContain("type your answer");
  expect(f.match(/line-\d+/g)).toHaveLength(13);
  // The bound follows the terminal's size while the activity is open.
  renderer.resize(60, 16);
  expect((await frame()).match(/line-\d+/g)).toHaveLength(9);
});

test("the stage fits its activity's height, and re-fits as it grows", async () => {
  const { renderer, shell, frame } = await shellOf(60, 24, withInput);
  const activity = lines(renderer, ["STEP-1"]);
  shell.mountFocus(activity);
  let f = await frame();
  // A 1-row activity gets a 1-row stage, not the clamp with a dead void under it.
  expect(rowOf(f, "type your answer")).toBe(rowOf(f, "STEP-1") + 1);
  activity.add(new TextRenderable(renderer, { content: "STEP-2", flexShrink: 0 }));
  activity.add(new TextRenderable(renderer, { content: "STEP-3", flexShrink: 0 }));
  f = await frame();
  expect(rowOf(f, "STEP-3")).toBe(rowOf(f, "STEP-1") + 2);
  expect(rowOf(f, "type your answer")).toBe(rowOf(f, "STEP-3") + 1);
});

// --- the transcript reads bottom-up like a chat ------------------------------------------------

test("the lesson column is one connected block at the bottom (golden frame)", async () => {
  const { renderer, shell, frame } = await shellOf(80, 24, withInput);
  shell.setPanel(panelBox(renderer, ["Anchor idea", "Worked example", "Retrieval"]));
  shell.printLine(plain("NARRATION: write the function below."));
  shell.echoLearnerMessage("a learner line");
  shell.mountFocus(lines(renderer, ["ACTIVE-CARD-TOP", "card middle row", "ACTIVE-CARD-BOTTOM"]));
  const f = await frame();
  // Narration → learner line → card → input are ADJACENT rows: no void inside the reading block.
  const narration = rowOf(f, "NARRATION");
  const you = rowOf(f, "a learner line");
  const cardTop = rowOf(f, "ACTIVE-CARD-TOP");
  const cardBottom = rowOf(f, "ACTIVE-CARD-BOTTOM");
  expect(narration).toBeGreaterThan(-1);
  expect(you).toBe(narration + 1);
  expect(cardTop).toBe(you + 1);
  expect(cardBottom).toBe(cardTop + 2);
  expect(rowOf(f, "type your answer")).toBe(cardBottom + 1);
  // The free space collects in ONE place — between the 5-row panel and the narration.
  const rows = f.split("\n");
  for (let row = 5; row < narration; row++) expect(rows[row]?.trim() ?? "").toBe("");
  expect(f).toMatchSnapshot();
});

test("an overflowing transcript follows the newest line (sticky bottom)", async () => {
  const { shell, frame } = await shellOf(60, 12, withInput);
  for (let i = 0; i < 30; i++) shell.printLine(plain(`chat-line-${i}`));
  const f = await frame();
  expect(f).toContain("chat-line-29");
  expect(f).not.toContain("chat-line-0\n");
  expect(rowOf(f, "type your answer")).toBe(rowOf(f, "chat-line-29") + 1);
});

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
  expect(await frame()).toContain("(0s)");
  expect(t.running()).toBe(true);
  now += 5_000;
  t.tick();
  expect(await frame()).toContain("(5s)");
  shell.setThinking(false);
  expect(await frame()).not.toContain("thinking");
  expect(t.running()).toBe(false);
  expect(t.state.stops).toBe(1);
});

test("Shell.destroy() clears the thinking ticker (no leaked interval on teardown)", async () => {
  const t = fakeTicker();
  const { shell, frame } = await shellOf(64, 14, { ticker: t.ticker });
  shell.setThinking(true);
  await frame();
  shell.destroy();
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

import { expect, test } from "bun:test";
import { Shell } from "../src/shell";
import { ScriptedClient, setupRenderer } from "./helpers";

// The composer (live-session loop design §3). When the Shell is given an `input` option it adds a
// single-line input; on Enter it clears and hands the trimmed text to `submit`. A blank submit is a
// no-op. With no `input` option the Shell has no input (the playback/test layout is unchanged).

async function liveShell() {
  const setup = await setupRenderer(64, 18);
  const sent: string[] = [];
  const shell = new Shell(setup.renderer, new ScriptedClient(), {
    mode: "alternate-screen",
    input: { submit: (text) => sent.push(text) },
  });
  return { setup, shell, sent, dispose: () => setup.renderer.destroy() };
}

test("the input is present only when the input option is given", async () => {
  const setup = await setupRenderer(64, 18);
  try {
    const plain = new Shell(setup.renderer, new ScriptedClient(), { mode: "alternate-screen" });
    expect(plain.input).toBeUndefined();
  } finally {
    setup.renderer.destroy();
  }
  const { shell, dispose } = await liveShell();
  try {
    expect(shell.input).toBeDefined();
  } finally {
    dispose();
  }
});

test("Enter hands the trimmed text to submit and clears the input", async () => {
  const { setup, shell, sent, dispose } = await liveShell();
  try {
    await setup.renderOnce();
    shell.input?.focus();
    setup.mockInput.typeText("  mid is lo + hi over 2  ");
    setup.mockInput.pressEnter();
    expect(sent).toEqual(["mid is lo + hi over 2"]);
    expect(shell.input?.value).toBe("");
  } finally {
    dispose();
  }
});

test("a blank or whitespace-only submit is a no-op", async () => {
  const { setup, shell, sent, dispose } = await liveShell();
  try {
    await setup.renderOnce();
    shell.input?.focus();
    setup.mockInput.pressEnter();
    setup.mockInput.typeText("   ");
    setup.mockInput.pressEnter();
    expect(sent).toEqual([]);
  } finally {
    dispose();
  }
});

test("two submits arrive in order", async () => {
  const { setup, shell, sent, dispose } = await liveShell();
  try {
    await setup.renderOnce();
    shell.input?.focus();
    setup.mockInput.typeText("first");
    setup.mockInput.pressEnter();
    setup.mockInput.typeText("second");
    setup.mockInput.pressEnter();
    expect(sent).toEqual(["first", "second"]);
  } finally {
    dispose();
  }
});

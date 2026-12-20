import { expect, test } from "bun:test";
import { Shell } from "../src/shell";
import { setupRenderer } from "./helpers";

// The composer (live-session loop design §3). When the Shell is given an `input` option it adds a
// single-line input; on Enter it clears and hands the trimmed text to `submit`, or calls `empty` when
// there is no text. With no `input` option the Shell has no input.

async function liveShell() {
  const setup = await setupRenderer(64, 18);
  const sent: string[] = [];
  const empties: number[] = [];
  const shell = new Shell(setup.renderer, {
    input: { submit: (text) => sent.push(text), empty: () => empties.push(sent.length) },
  });
  return { setup, shell, sent, empties, dispose: () => setup.renderer.destroy() };
}

test("the input is present only when the input option is given", async () => {
  const setup = await setupRenderer(64, 18);
  try {
    const plain = new Shell(setup.renderer);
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

test("Enter with no text, or only spaces, submits nothing and calls empty", async () => {
  const { setup, shell, sent, empties, dispose } = await liveShell();
  try {
    await setup.renderOnce();
    shell.input?.focus();
    setup.mockInput.pressEnter();
    expect(empties).toHaveLength(1);
    setup.mockInput.typeText("   ");
    setup.mockInput.pressEnter();
    expect(sent).toEqual([]);
    expect(empties).toHaveLength(2);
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

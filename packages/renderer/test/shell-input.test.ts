import { expect, test } from "bun:test";
import { Shell } from "../src/shell";
import { setupRenderer } from "./helpers";

// The composer: a paste keeps its words apart, and at 10,000 characters the composer cuts the text and
// says so until the learner deletes text or sends it. No journey sees the sign go away again.

async function liveShell() {
  const setup = await setupRenderer(64, 18);
  const sent: string[] = [];
  const shell = new Shell(setup.renderer, { input: { submit: (text) => sent.push(text) } });
  return { setup, shell, sent, dispose: () => setup.renderer.destroy() };
}

test("a paste keeps its words apart, and the composer says when it cuts a text", async () => {
  const { setup, shell, sent, dispose } = await liveShell();
  const cut = async () => {
    await setup.renderOnce();
    return setup.captureCharFrame().includes("the rest is cut");
  };
  try {
    shell.input?.focus();
    for (const lines of ["one\ntwo", "one\r\ntwo", "one\rtwo\n", "one\n\n two"]) {
      await setup.mockInput.pasteBracketedText(lines);
      setup.mockInput.pressEnter();
    }
    expect(sent.splice(0).map((s) => s.split(/ +/))).toEqual(Array(4).fill(["one", "two"]));

    await setup.mockInput.pasteBracketedText("x".repeat(10_000));
    expect(await cut()).toBe(false);
    setup.mockInput.typeText("y");
    expect(await cut()).toBe(true);
    setup.mockInput.pressBackspace();
    expect(await cut()).toBe(false);
    // A letter that does not fit is cut whole, so the text is then shorter than the limit.
    await setup.mockInput.pasteBracketedText("👍👍");
    expect(await cut()).toBe(true);
    setup.mockInput.pressEnter();
    expect(sent).toEqual(["x".repeat(9_999)]);
    expect(await cut()).toBe(false);
  } finally {
    dispose();
  }
});

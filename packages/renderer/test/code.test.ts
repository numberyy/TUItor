import { afterEach, expect, spyOn, test } from "bun:test";
import { getTreeSitterClient, TextareaRenderable } from "@opentui/core";
import type { TestRendererSetup } from "@opentui/core/testing";
import { codeView, colorEditor } from "../src/code";
import { CodeBox } from "../src/codebox";
import { Shell } from "../src/shell";
import { codeColors, prose, theme } from "../src/theme";
import { ScriptedClient, setupRenderer } from "./helpers";

// The colors of program code, read from the rendered cells. The parser runs in a worker, so each test
// renders until the colors it waits for are there.

const KEYWORD = codeColors.keyword?.fg;
const LITERAL = codeColors.string?.fg;

let setup: TestRendererSetup;

afterEach(async () => {
  setup.renderer.destroy();
  await setup.renderer.closed;
});

// The runs of text on screen that have this color.
function inColor(color: string | undefined): string[] {
  return setup
    .captureSpans()
    .lines.flatMap((l) => l.spans)
    .filter((s) => hex(s.fg.toInts()) === color && s.text.trim() !== "")
    .map((s) => s.text.trim());
}

function hex(rgba: number[]): string {
  return `#${rgba
    .slice(0, 3)
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("")}`;
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  do {
    await setup.renderOnce();
    if (ready()) return;
    await Bun.sleep(5);
  } while (Date.now() < deadline);
  throw new Error(`never ready; the screen:\n${setup.captureCharFrame()}`);
}

function editorWith(code: string): TextareaRenderable {
  const editor = new TextareaRenderable(setup.renderer, { initialValue: code, width: "100%" });
  setup.renderer.root.add(editor);
  colorEditor(editor, (why) => {
    throw new Error(why);
  });
  return editor;
}

test("the editor colors code with wide characters and tabs, and again when the learner types", async () => {
  setup = await setupRenderer(60, 8);
  const editor = editorWith("const 中 = 'é中😀';\n\treturn 42;");
  await until(() => inColor(KEYWORD).length === 2);
  expect(inColor(KEYWORD)).toEqual(["const", "return"]);
  expect(inColor(LITERAL)).toEqual(["'é中😀'", "42"]);
  editor.gotoBufferHome();
  editor.insertText("x");
  await until(() => inColor(KEYWORD).length === 1);
  expect(inColor(KEYWORD)).toEqual(["return"]);
  expect(inColor(LITERAL)).toEqual(["'é中😀'", "42"]);
});

test("a line that wraps has its colors on each row", async () => {
  setup = await setupRenderer(24, 8);
  editorWith("const a = total(1, 2) + 'three';\nreturn 4;");
  await until(() => inColor(KEYWORD).length === 2);
  expect(setup.captureCharFrame().split("\n")[2]).toContain("return 4;");
  expect(inColor(KEYWORD)).toEqual(["const", "return"]);
  expect(inColor(LITERAL)).toEqual(["1", "2", "'three'", "4"]);
});

test("long code has its colors to the end", async () => {
  setup = await setupRenderer(60, 8);
  const editor = editorWith(`${"f(1, 2, 3);\n".repeat(300)}return 'end';`);
  editor.gotoBufferEnd();
  await until(() => inColor(KEYWORD).length > 0);
  expect(inColor(KEYWORD)).toEqual(["return"]);
  expect(inColor(LITERAL).at(-1)).toBe("'end'");
});

test("code to read has the same colors; the rest has the text color", async () => {
  setup = await setupRenderer(60, 8);
  setup.renderer.root.add(codeView(setup.renderer, "sum([1]) === 1\nconst ok = true;"));
  await until(() => inColor(KEYWORD).length > 0);
  expect(inColor(codeColors.function?.fg)).toEqual(["sum"]);
  expect(inColor(LITERAL)).toEqual(["1", "1", "true"]);
  expect(inColor(theme.text)).toContain("ok =");
});

test("the code of a question and of an answer keeps its colors when the question is closed", async () => {
  setup = await setupRenderer(60, 12);
  const shell = new Shell(setup.renderer);
  const { settle } = shell.printBlock([prose("Fix it.", true), { code: "  sum([1]) === 1" }], true);
  shell.echoLearnerMessage({ code: "return 2" });
  await until(() => inColor(KEYWORD).length > 0 && inColor(LITERAL).length === 3);
  settle();
  await setup.renderOnce();
  expect(inColor(KEYWORD)).toEqual(["return"]);
  expect(inColor(LITERAL)).toEqual(["1", "1", "2"]);
});

test("a parser failure shows once under the code, and the code stays", async () => {
  setup = await setupRenderer(60, 16);
  const asked = spyOn(getTreeSitterClient(), "highlightOnce").mockResolvedValue({
    error: "no parser",
  });
  const task = { language: "js" as const, starter: "return 1", tests: ["true"] };
  const box = new CodeBox(setup.renderer, "code", task, new ScriptedClient(), async () => {});
  setup.renderer.root.add(box);
  await until(() => setup.captureCharFrame().includes("The code has no colors: no parser"));
  expect(setup.captureCharFrame()).toContain("return 1");
  const before = asked.mock.calls.length;
  box.editor.insertText("x");
  await setup.renderOnce();
  expect(asked).toHaveBeenCalledTimes(before);
  expect(setup.captureCharFrame().split("no colors")).toHaveLength(2);
});

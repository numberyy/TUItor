import {
  BoxRenderable,
  CliRenderEvents,
  fg,
  type KeyEvent,
  RenderableEvents,
  type RenderContext,
  ScrollBoxRenderable,
  StyledText,
  TextareaRenderable,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { CodeTask, RunResult } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { colorEditor } from "./code";
import { languageTitle } from "./highlight";
import { FIT_CONTENT, SCROLLBAR, stageRows } from "./shell";
import { type KeyHint, theme } from "./theme";

// The editor of a code question (spec 12 §6.6), on the stage under the transcript: the starter code in
// a textarea. ctrl-s sends the code as the answer, and the app runs the question's tests on it. ctrl-r
// runs the code with no grade and shows what it printed; it does not run the tests, so the first
// submit is the answer.

// The textarea grows with the code between these two, then scrolls. The whole box fits the stage: on a
// small window, or when there is a result to show, the textarea gets fewer rows.
const MIN_ROWS = 3;
const MAX_ROWS = 14;
// A longer result scrolls within these rows.
const MAX_RESULT_ROWS = 5;

export const CODE_KEYS: KeyHint[] = [
  ["ctrl-s", "submit"],
  ["ctrl-r", "run"],
  ["tab", "indent"],
  ["esc", "leave"],
  ["pgup", "scroll"],
];

export class CodeBox extends BoxRenderable {
  readonly editor: TextareaRenderable;
  // Under the code: what the last run printed, or why an action failed.
  private result?: ScrollBoxRenderable;
  private busy = false;

  constructor(
    ctx: RenderContext,
    id: string,
    private readonly task: CodeTask,
    private readonly client: DispatchClient,
    private readonly submit: (code: string) => Promise<void>,
    // The learner's code from an earlier sitting; the editor opens with it in place of the starter.
    kept?: string,
  ) {
    super(ctx, {
      id,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      title: ` ${languageTitle(task.language)} `,
      titleColor: theme.text,
      marginTop: 1,
      maxHeight: boxRows(ctx.height),
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
    });
    this.editor = new TextareaRenderable(ctx, {
      id: `${id}-editor`,
      width: "100%",
      minHeight: MIN_ROWS,
      maxHeight: MAX_ROWS,
      flexShrink: 1,
      initialValue: kept ?? task.starter,
      // opentui moves Home and End to the start and end of the whole text; in code they mean the line.
      // The visual-line actions stay put at the line edges; line-home and line-end move to the next line.
      keyBindings: [
        { name: "home", action: "visual-line-home" },
        { name: "end", action: "visual-line-end" },
      ],
      textColor: theme.text,
      focusedTextColor: theme.text,
      backgroundColor: "transparent",
      focusedBackgroundColor: "transparent",
      cursorColor: theme.accent,
    });
    this.add(this.editor);
    colorEditor(
      this.editor,
      (why) => this.show(new StyledText([fg(theme.muted)(`The code has no colors: ${why}`)])),
      task.language,
    );
    ctx.on(CliRenderEvents.RESIZE, this.fit);
    this.editor.onKeyDown = (k) => this.key(k);
    this.editor.on(RenderableEvents.FOCUSED, () => {
      this.borderColor = theme.accent;
    });
    this.editor.on(RenderableEvents.BLURRED, () => {
      this.borderColor = theme.border;
    });
  }

  protected destroySelf(): void {
    this.ctx.off(CliRenderEvents.RESIZE, this.fit);
    super.destroySelf();
  }

  private readonly fit = (): void => {
    this.maxHeight = boxRows(this.ctx.height);
  };

  focus(): void {
    this.editor.focus();
  }

  // The learner's code while it is not submitted; undefined when they wrote nothing yet.
  get draft(): string | undefined {
    const code = this.editor.plainText;
    return code === this.task.starter || code.trim() === "" ? undefined : code;
  }

  private key(k: KeyEvent): void {
    if (k.name === "tab" && !k.ctrl && !k.shift && !k.meta) {
      k.preventDefault();
      this.editor.insertText("  ");
      return;
    }
    if (!k.ctrl || (k.name !== "s" && k.name !== "r")) return;
    k.preventDefault();
    void this.guarded(k.name === "s" ? () => this.submit(this.editor.plainText) : () => this.run());
  }

  // One action at a time; a failed one shows under the code, never silently.
  private async guarded(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await action();
    } catch (e) {
      this.show(new StyledText([fg(theme.wrong)(`Not done: ${(e as Error).message}`)]));
    } finally {
      this.busy = false;
    }
  }

  private async run(): Promise<void> {
    const res = (
      await this.client.call({
        method: "runCode",
        params: { source: this.editor.plainText, language: this.task.language },
      })
    ).result;
    if (res.outcome !== "ok") {
      const why = res.outcome === "refusal" ? res.refusal.reason : res.error.message;
      throw new Error(why);
    }
    this.show(outputOf(res.value as RunResult, this.task.language));
  }

  private show(content: StyledText): void {
    if (this.result) {
      this.remove(this.result);
      this.result.destroyRecursively();
    }
    this.result = new ScrollBoxRenderable(this.ctx, {
      width: "100%",
      maxHeight: MAX_RESULT_ROWS,
      flexShrink: 0,
      verticalScrollbarOptions: SCROLLBAR,
      contentOptions: FIT_CONTENT,
    });
    this.result.focusable = false;
    this.result.add(new TextRenderable(this.ctx, { wrapMode: "word", width: "100%", content }));
    this.add(this.result);
  }
}

// The rows of the whole box: the stage, without the gap above the box.
function boxRows(windowRows: number): number {
  return stageRows(windowRows) - 1;
}

// What a run printed, its value or its error, one line each.
function outputOf(result: RunResult, language: CodeTask["language"]): StyledText {
  const lines: TextChunk[][] = [];
  if (result.output.length > 0) {
    for (const line of result.output.split("\n")) {
      lines.push([fg(theme.muted)("> "), fg(theme.text)(line)]);
    }
  }
  if (result.truncated) lines.push([fg(theme.wrong)("… cut, too long to show")]);
  if (result.error !== undefined) lines.push([fg(theme.wrong)(`error: ${result.error}`)]);
  else if (result.value !== undefined) {
    lines.push([fg(theme.accent)("=> "), fg(theme.text)(result.value)]);
  }
  if (lines.length === 0) {
    const printHint =
      language === "python"
        ? "print(...)"
        : language === "c"
          ? "printf(...)"
          : language === "rust"
            ? "println!(...)"
            : "console.log(...)";
    lines.push([fg(theme.muted)(`(no output — add ${printHint} to inspect, or ctrl-s to submit)`)]);
  }
  return new StyledText(
    lines.flatMap((line, i) => (i === 0 ? line : [fg(theme.text)("\n"), ...line])),
  );
}

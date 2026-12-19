import {
  BoxRenderable,
  CliRenderEvents,
  fg,
  type KeyEvent,
  RenderableEvents,
  type RenderContext,
  StyledText,
  TextareaRenderable,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { CodeTask, RunResult } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { stageRows } from "./shell";
import { type KeyHint, theme } from "./theme";

// The editor of a code question (spec 12 §6.6), on the stage under the transcript: the starter code in
// a textarea. ctrl-s sends the code as the answer, and the app runs the question's tests on it. ctrl-r
// runs the code with no grade and shows what it printed; it does not run the tests, so the first
// submit is the answer.

// The textarea grows with the code between these two, then scrolls. On a small window it stops
// earlier, so that its whole frame fits the stage.
const MIN_ROWS = 3;
const MAX_ROWS = 14;
// The rows of the box that are not code: the frame and the gap above it.
const CHROME_ROWS = 3;

export const CODE_KEYS: KeyHint[] = [
  ["ctrl-s", "submit"],
  ["ctrl-r", "run"],
  ["tab", "leave"],
  ["pgup", "scroll"],
];

export class CodeBox extends BoxRenderable {
  readonly editor: TextareaRenderable;
  private problem?: TextRenderable;
  private output?: TextRenderable;
  private busy = false;

  constructor(
    ctx: RenderContext,
    id: string,
    private readonly task: CodeTask,
    private readonly client: DispatchClient,
    private readonly submit: (code: string) => Promise<void>,
  ) {
    super(ctx, {
      id,
      border: true,
      borderStyle: "rounded",
      borderColor: theme.border,
      title: ` ${task.language === "ts" ? "TypeScript" : "JavaScript"} `,
      titleColor: theme.text,
      marginTop: 1,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
    });
    this.editor = new TextareaRenderable(ctx, {
      id: `${id}-editor`,
      width: "100%",
      initialValue: task.starter,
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
    this.fit();
    this.editor.onContentChange = this.fit;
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
    const room = Math.min(MAX_ROWS, stageRows(this.ctx.height) - CHROME_ROWS);
    this.editor.height = Math.max(MIN_ROWS, Math.min(room, this.editor.lineCount));
  };

  focus(): void {
    this.editor.focus();
  }

  private key(k: KeyEvent): void {
    if (!k.ctrl || (k.name !== "s" && k.name !== "r")) return;
    k.preventDefault();
    void this.guarded(k.name === "s" ? () => this.submit(this.editor.plainText) : () => this.run());
  }

  // One action at a time; a failed one shows under the code, never silently.
  private async guarded(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.problem = this.replace(this.problem);
    try {
      await action();
    } catch (e) {
      const content = new StyledText([fg(theme.wrong)(`Not done: ${(e as Error).message}`)]);
      this.problem = this.replace(
        this.problem,
        new TextRenderable(this.ctx, { wrapMode: "word", width: "100%", content }),
      );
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
    this.output = this.replace(this.output, outputBlock(this.ctx, res.value as RunResult));
  }

  private replace(old?: TextRenderable, next?: TextRenderable): TextRenderable | undefined {
    if (old) {
      this.remove(old);
      old.destroy();
    }
    if (next) this.add(next);
    return next;
  }
}

// What a run printed, its value or its error.
function outputBlock(ctx: RenderContext, result: RunResult): TextRenderable {
  const chunks: TextChunk[] = [];
  if (result.output.length > 0) {
    for (const line of result.output.split("\n")) {
      chunks.push(fg(theme.muted)("> "), fg(theme.text)(line), fg(theme.text)("\n"));
    }
  }
  if (result.truncated) {
    chunks.push(fg(theme.wrong)("… output truncated (cap reached)"), fg(theme.text)("\n"));
  }
  if (result.error !== undefined) {
    chunks.push(fg(theme.wrong)(`error: ${result.error}`), fg(theme.text)("\n"));
  } else if (result.value !== undefined) {
    chunks.push(fg(theme.accent)("=> "), fg(theme.text)(result.value), fg(theme.text)("\n"));
  }
  if (chunks.length === 0) chunks.push(fg(theme.muted)("(no output)"));
  return new TextRenderable(ctx, { wrapMode: "none", content: new StyledText(chunks) });
}

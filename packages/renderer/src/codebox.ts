import {
  BoxRenderable,
  dim,
  fg,
  type KeyEvent,
  type RenderContext,
  type StyledText,
  TextareaRenderable,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { CodeTask, RunResult } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { theme } from "./theme";

// The editor of a code question (spec 12 §6.6), on the stage under the transcript: the starter code in
// a textarea. ctrl-s sends the code as the answer, and the app runs the question's tests on it. ctrl-r
// runs the code with no grade and shows what it printed; it does not run the tests, so the first
// submit is the answer.

// The textarea grows with the code up to this many rows, then scrolls.
const MAX_ROWS = 14;

export class CodeBox extends BoxRenderable {
  readonly editor: TextareaRenderable;
  private readonly status: TextRenderable;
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
      borderColor: theme.border,
      title: `${task.language === "ts" ? "TypeScript" : "JavaScript"} · ctrl-s submit · ctrl-r run · tab leave`,
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
    });
    this.editor = new TextareaRenderable(ctx, {
      id: `${id}-editor`,
      height: Math.min(MAX_ROWS, Math.max(3, task.starter.split("\n").length + 1)),
      width: "100%",
      initialValue: task.starter,
      // opentui moves Home and End to the start and end of the whole text; in code they mean the line.
      // The visual-line actions stay put at the line edges; line-home and line-end move to the next line.
      keyBindings: [
        { name: "home", action: "visual-line-home" },
        { name: "end", action: "visual-line-end" },
      ],
      textColor: theme.text,
      backgroundColor: "#1e1e1e",
      focusedBackgroundColor: "#252526",
    });
    this.status = new TextRenderable(ctx, { content: "" });
    this.add(this.editor);
    this.add(this.status);
    this.editor.onKeyDown = (k) => this.key(k);
  }

  focus(): void {
    this.editor.focus();
  }

  private key(k: KeyEvent): void {
    if (!k.ctrl || (k.name !== "s" && k.name !== "r")) return;
    k.preventDefault();
    void this.guarded(k.name === "s" ? () => this.submit(this.editor.plainText) : () => this.run());
  }

  // One action at a time; a failed one shows on the status line, never silently.
  private async guarded(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await action();
    } catch (e) {
      this.status.content = {
        chunks: [fg(theme.wrong)(`action failed: ${(e as Error).message}`)],
      } as StyledText;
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
    if (this.output) this.remove(this.output.id);
    this.output = outputBlock(this.ctx, res.value as RunResult);
    this.add(this.output);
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
  if (chunks.length === 0) chunks.push(dim("(no output)"));
  return new TextRenderable(ctx, { wrapMode: "none", content: { chunks } as StyledText });
}

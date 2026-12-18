import {
  BoxRenderable,
  dim,
  fg,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { RunResult } from "@tuitor/schemas";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";

// Output Prefab (v0.2; roadmap 02 run_code display). A display-only pane: the source that was
// run, the captured output stream, the final value or error, and a truncation marker when the
// daemon's output cap clipped the stream. The widget decides nothing — the daemon already ran the
// code and returned a structured RunResult (a guest fault is data here, not a crash). Plain and
// deterministic like the markdown prefab so golden frames stay stable.

export type OutputProps = {
  source: string;
  language: "js" | "ts";
  result: RunResult;
};

// Unique root id per mount (`output-<n>`), same reasoning as the markdown prefab: run panes stack
// in the transcript across a session, the Shell tracks/folds/unmounts by renderable id, and
// opentui's remove-by-id takes the first match — a fixed id made a later pane's teardown hit the
// earliest one instead.
let nextOutputId = 0;

export const outputPrefab: PrefabDef<OutputProps> = {
  manifest: prefabManifest({
    name: "output",
    description: "A pane showing run_code source, its captured output, and any error.",
    propsSchema: {
      type: "object",
      properties: { source: { type: "string" }, language: { type: "string" } },
      required: ["source", "result"],
    },
    events: [],
  }),
  mount({ ctx, props }) {
    const root = new BoxRenderable(ctx, {
      id: `output-${nextOutputId++}`,
      border: true,
      borderColor: theme.border,
      title: `run (${props.language})`,
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
    });
    root.add(sourceGutter(ctx, props.source));
    root.add(outputBlock(ctx, props.result));
    return root;
  },
};

// A read-only source block with a dim gutter rule down the left — the shared "show the source that
// produced this" renderer used by the output pane and the editor's frozen pre/post regions.
export function sourceGutter(ctx: RenderContext, source: string): TextRenderable {
  const chunks: TextChunk[] = [];
  for (const line of source.split("\n")) {
    chunks.push(dim("│ "), fg(theme.text)(line), fg(theme.text)("\n"));
  }
  return new TextRenderable(ctx, { wrapMode: "none", content: { chunks } as StyledText });
}

// What a run printed, its value or its error: the output pane's body, and the run line of a code
// question's editor.
export function outputBlock(ctx: RenderContext, result: RunResult): TextRenderable {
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

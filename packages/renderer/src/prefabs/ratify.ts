import {
  BoxRenderable,
  bold,
  dim,
  fg,
  type KeyEvent,
  type RenderContext,
  type StyledText,
  TextareaRenderable,
  TextRenderable,
} from "@opentui/core";
import type { Item } from "@tuitor/schemas";
import type { DispatchClient } from "../client";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";
import { cueLine, doneCue } from "./cue";
import { runGuarded } from "./run-guarded";

// Ratify card Prefab (CONTEXT: ratify-before-schedule). At an Activity boundary the learner
// gives each proposed Item a verdict: keep / edit / drop. keep/drop are an `item_ratified`
// Signal; the Registrar turns keep into a schedulable Item and lets a drop stay an unschedulable
// proposal forever. The widget decides nothing — it shows the proposal and reports the choice.
//
// edit (v0.2 — closes the v0.1 leftover): [e] opens an inline editor on what the card displays —
// the prompt text, and for an MCQ the option lines. On confirm the renderer reconstructs the FULL
// edited Item and sends it through the DIRECT `ratify` route (Registrar.ratify accepts the full
// edited Item and applies it in one transaction; the Signal path keeps refusing a bare `edited`
// because a diff string cannot reconstruct an Item — finding). The `item_ratified(edited)` Episode
// moment lands inside that direct route. Editing the raw JSON body would be clumsy, so the scope is
// honest: edit the prompt and (MCQ) options — exactly what the card shows.

export type RatifyProps = {
  item: string;
  prompt: string;
  // A one-line preview of what would be scheduled (the body summary).
  preview: string;
  // The full proposed Item, required for the edit affordance to reconstruct the edited Item. Absent
  // disables editing (the card still keeps/drops) — a degraded but never broken affordance.
  full?: Item;
};

export const ratifyPrefab: PrefabDef<RatifyProps> = {
  manifest: prefabManifest({
    name: "ratify",
    description: "A keep/edit/drop card for one proposed review item at an activity boundary.",
    propsSchema: {
      type: "object",
      properties: { item: { type: "string" }, prompt: { type: "string" } },
      required: ["item", "prompt"],
    },
    events: [{ name: "item_ratified", payloadSchema: { type: "object" } }],
  }),
  mount({ ctx, props, client, onContinue, onComplete }) {
    return new RatifyRenderable(ctx, props, client, onContinue, onComplete);
  },
};

// The one-line struggle summary shown on the ratify card (v0.2): what the system inferred from
// the learner's struggle (doc 8). Pure — undefined when the Item carries no struggle metadata, so
// a normal Item's card is byte-identical to v0.1's. Deterministic text for golden frames.
function ratifyStruggleLine(item: Item | undefined): string | undefined {
  if (!item) return undefined;
  const parts: string[] = [];
  if (item.difficultyEstimate) parts.push(`inferred: ${item.difficultyEstimate}`);
  if (item.suggestedMisconceptions && item.suggestedMisconceptions.length > 0) {
    parts.push(`misconceptions: ${item.suggestedMisconceptions.join(", ")}`);
  }
  return parts.length > 0 ? parts.join("  ") : undefined;
}

class RatifyRenderable extends BoxRenderable {
  private decided = false;
  private busy = false;
  private editing = false;
  private readonly statusLine: TextRenderable;
  // The inline edit surface, built lazily on first [e]. The prompt editor is always present; the
  // options editor exists only for an MCQ Item.
  private promptEditor: TextareaRenderable | undefined;
  private optionsEditor: TextareaRenderable | undefined;
  // The forward affordance latch (felt-stuck core): fired once so a double-[n] in the decided state
  // advances the lesson once. onComplete is edge-fired inline at the decided transition (keep/drop or
  // a confirmed edit — each latches `decided`, so it fires exactly once).
  private continued = false;

  constructor(
    ctx: RenderContext,
    private readonly props: RatifyProps,
    private readonly client: DispatchClient,
    // The explicit-continue wake (felt-stuck core): once the verdict is RECORDED the learner presses [n]
    // to advance, emitting a widget_continue so the agent mounts the next card/rung. Absent on a
    // non-live mount.
    private readonly onContinue?: () => void,
    // The completion edge: fired once when the verdict lands (keep/drop, or a confirmed edit), so the
    // host raises the [n] hint.
    private readonly onComplete?: () => void,
  ) {
    super(ctx, {
      id: `ratify-${props.item}`,
      border: true,
      borderColor: theme.border,
      title: "ratify",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
      focusedBorderColor: theme.accent,
    });
    this.add(
      new TextRenderable(ctx, {
        wrapMode: "word",
        content: { chunks: [bold(fg(theme.text)(props.prompt))] } as StyledText,
      }),
    );
    this.add(
      new TextRenderable(ctx, {
        wrapMode: "word",
        content: { chunks: [dim(props.preview)] } as StyledText,
      }),
    );
    // Struggle-seeded curriculum metadata (v0.2; doc 8): when the proposed Item carries a
    // difficulty estimate or inferred misconception tags, show them so the learner SEES what the
    // system inferred (it is curriculum context, never an FSRS grade). Rendered only when present.
    const struggleLine = ratifyStruggleLine(props.full);
    if (struggleLine) {
      this.add(
        new TextRenderable(ctx, {
          wrapMode: "word",
          content: { chunks: [dim(struggleLine)] } as StyledText,
        }),
      );
    }
    // The advancement cue (G10): the verdict keys, with "[tab] message tutor" kept discoverable while
    // the card holds focus — the same footer shape every interactive prefab shows.
    this.statusLine = new TextRenderable(ctx, {
      content: cueLine("[k] keep  [e] edit  [d] drop"),
    });
    this.add(this.statusLine);
    this.onKeyDown = (k) => this.handleKey(k);
  }

  // Verdict keys on the host box (focused until edit opens). Once editing, focus moves to the
  // prompt textarea and ctrl-s (the confirm chord) is handled on the textarea's own onKeyDown —
  // opentui routes keys to the focused renderable, so the box's handler is dormant during editing.
  private handleKey(k: KeyEvent): void {
    // Once decided, the only affordance is [n] next part — advance the lesson once (latched), the same
    // done-state cue every graded widget offers so the learner is never stranded on a verdict.
    if (this.decided) {
      if (k.name === "n" && !this.continued) {
        this.continued = true;
        this.onContinue?.();
      }
      return;
    }
    if (this.busy || this.editing) return;
    if (k.name === "k") void this.run(() => this.decide({ verdict: "kept" }));
    else if (k.name === "d") void this.run(() => this.decide({ verdict: "dropped" }));
    else if (k.name === "e") this.openEdit();
  }

  // The confirm chord lives on the editing textareas (the focused renderables during edit): a
  // renderable's onKeyDown fires for every key it sees, so ctrl-s confirms from either editor while
  // plain typing stays with the textarea.
  private handleEditKey(k: KeyEvent): void {
    if (this.busy || this.decided) return;
    if (k.ctrl && k.name === "s") void this.run(() => this.confirmEdit());
  }

  // Open the inline editor on the prompt and (MCQ) options. No-op without the full Item — the edit
  // affordance degrades to keep/drop rather than editing a body it does not have.
  private openEdit(): void {
    if (this.editing || !this.props.full) return;
    this.editing = true;
    const box = new BoxRenderable(this.ctx, {
      id: `ratify-edit-${this.props.item}`,
      flexDirection: "column",
      width: "100%",
    });
    box.add(new TextRenderable(this.ctx, { content: { chunks: [dim("prompt:")] } as StyledText }));
    this.promptEditor = new TextareaRenderable(this.ctx, {
      id: `ratify-prompt-${this.props.item}`,
      height: 2,
      width: "100%",
      initialValue: this.props.full.prompt,
      textColor: theme.text,
    });
    this.promptEditor.onKeyDown = (k) => this.handleEditKey(k);
    box.add(this.promptEditor);
    if (this.props.full.body.format === "mcq") {
      box.add(
        new TextRenderable(this.ctx, {
          content: { chunks: [dim("options (one per line):")] } as StyledText,
        }),
      );
      this.optionsEditor = new TextareaRenderable(this.ctx, {
        id: `ratify-options-${this.props.item}`,
        height: Math.max(2, this.props.full.body.options.length + 1),
        width: "100%",
        initialValue: this.props.full.body.options.join("\n"),
        textColor: theme.text,
      });
      this.optionsEditor.onKeyDown = (k) => this.handleEditKey(k);
      box.add(this.optionsEditor);
    }
    this.add(box);
    this.promptEditor.focus();
    this.statusLine.content = { chunks: [dim("[ctrl-s] confirm edit")] } as StyledText;
  }

  private run(action: () => Promise<void>): Promise<void> {
    return runGuarded(
      () => this.busy,
      (b) => {
        this.busy = b;
      },
      this.statusLine,
      action,
    );
  }

  // Reconstruct the full edited Item from the editor text and send it through the DIRECT ratify
  // route, plus the item_ratified(edited) Signal carrying the prompt diff (the Episode moment lands
  // in the direct route). The Signal path keeps refusing a bare edited (unchanged); this is the only
  // path that carries the full Item.
  private async confirmEdit(): Promise<void> {
    const full = this.props.full;
    if (!full || !this.promptEditor) return;
    const newPrompt = this.promptEditor.plainText;
    let body = full.body;
    if (body.format === "mcq" && this.optionsEditor) {
      const options = this.optionsEditor.plainText.split("\n").filter((l) => l.length > 0);
      body = { ...body, options };
    }
    const edited: Item = { ...full, prompt: newPrompt, body };
    const res = (
      await this.client.call({
        method: "ratify",
        params: { item: this.props.item, verdict: "edited", edited },
      })
    ).result;
    if (res.outcome === "refusal") {
      this.statusLine.content = { chunks: [fg(theme.muted)(res.refusal.reason)] } as StyledText;
      return;
    }
    if (res.outcome === "error") {
      this.statusLine.content = {
        chunks: [fg(theme.wrong)(`edit failed: ${res.error.message}`)],
      } as StyledText;
      return;
    }
    this.decided = true;
    this.editing = false;
    this.statusLine.content = {
      chunks: [fg(theme.correct)("edited   "), ...doneCue().chunks],
    } as StyledText;
    // The edited verdict landed. Focus moved to the textarea when the editor opened, so hand it back
    // to the card — otherwise [n] would type into the (now inert) editor instead of advancing.
    this.focus();
    // Fire the completion edge so the host raises the "[n] next part" hint.
    this.onComplete?.();
  }

  // Exactly one verdict Signal per card for keep/drop: `decided`/`busy` latch the choice so rapid
  // repeats do not double-ratify. Edit does not use this path (it rides the direct ratify route).
  private async decide(decision: { verdict: "kept" } | { verdict: "dropped" }): Promise<void> {
    await this.client.call({
      method: "record",
      params: {
        signal: { kind: "item_ratified", item: this.props.item, decision },
        session: undefined,
      },
    });
    this.decided = true;
    this.statusLine.content = {
      chunks: [fg(theme.correct)(`${decision.verdict}   `), ...doneCue().chunks],
    } as StyledText;
    // The verdict is recorded — fire the completion edge so the host raises the "[n] next part" hint.
    this.onComplete?.();
  }
}

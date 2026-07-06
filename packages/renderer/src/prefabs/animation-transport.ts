import {
  BoxRenderable,
  dim,
  fg,
  type KeyEvent,
  type RenderContext,
  type StyledText,
  TextRenderable,
} from "@opentui/core";
import { type AnimationTransportProps, type Scene, sceneTextOutline } from "@tuitor/schemas";
import { type PrefabDef, prefabManifest } from "../prefab";
import { SceneRenderable } from "../scene";
import { theme } from "../theme";
import { cueLine, exploratoryCue } from "./cue";

// Animation-transport Prefab (slice R3; catalog §4 — play/pause/scrub/step over any Scene). A
// learner-paced wrapper around a Scene's authored steps: the body is a SceneRenderable (TRUE reuse —
// it already owns the step fold, the gate round-trip, and the text-outline degrade), and the
// transport adds the play/pause/scrub/step affordance + a position readout above it. The learner
// drives it: [space] plays/pauses, [→] steps forward, [←] steps back, and a scrub bar shows where
// in the steps they are. Stepping is ARROWS ONLY — [n] is reserved lesson-wide for "next part"
// (every completed activity advances the lesson with [n]), so the transport must not shadow it
// with a widget-local step; [enter] stays the explicit continue.
//
// Never auto-run faster than comprehension (§3f): autoplay is OPT-IN (`autoplayMs`, a per-step dwell)
// and always pausable, and it HALTS at a gate step — the engagement precondition wins over the
// transport. A scene with no `autoplayMs` is step-only (the default); a non-scrubbable scene hides
// the scrub affordance. Determinism: the default mount and every golden frame are learner-paced (no
// timer fires), so a frame is a pure function of the props + the paged-to step. The ladder lands: an
// unrenderable Scene degrades inside the SceneRenderable to its text outline, and a transport that
// cannot mount one at all falls to the markdown outline (transportMarkdown).
//
// G3 — the engagement guarantee on the autoplay/scrub path: the body the transport wraps is a
// RENDERER-LOCAL SceneRenderable (no DispatchClient on the prefab seam, so no live gate), which folds
// past a gate step freely. So if an agent authors a transport over a scene that carries a gate step
// (predict-then-reveal), neither manual paging nor autoplay would force the prediction — the watched
// reveal the daemon's mount precondition forbids would sneak in through the transport. The transport
// therefore enforces the gate ITSELF, renderer-side, off the Scene's own gate steps (exactly what the
// AnimationTransportProps schema promises): FORWARD travel halts AT a gate step and refuses to fold
// past it, surfacing the gate's prompt as a checkpoint. There is no daemon here to record an attempt
// and unlock, so a transport-wrapped gate is a hard stop — the lesson must mount it as a live gated
// Scene to let the learner attempt-and-cross. Backward travel is never blocked (a gate guards only
// forward reveal).

export type { AnimationTransportProps } from "@tuitor/schemas";

export const animationTransportPrefab: PrefabDef<AnimationTransportProps> = {
  manifest: prefabManifest({
    name: "animation-transport",
    description:
      "A learner-paced transport (play/pause/scrub/step) over a scene's authored steps; autoplay opt-in, halts at gates.",
    propsSchema: {
      type: "object",
      properties: {
        scene: { type: "object" },
        autoplayMs: { type: "number" },
        scrubbable: { type: "boolean" },
      },
      required: ["version", "scene"],
    },
    events: [],
  }),
  mount({ ctx, props, onContinue }) {
    return new AnimationTransportRenderable(ctx, props, onContinue);
  },
};

class AnimationTransportRenderable extends BoxRenderable {
  // The wrapped Scene body — owns the fold, gate, and degrade. The transport only drives it.
  private readonly scene: SceneRenderable | undefined;
  private readonly stepCount: number;
  private readonly scrubbable: boolean;
  private readonly positionLine: TextRenderable;
  private readonly statusLine: TextRenderable;
  // Whether autoplay is currently running. Off by default (never auto-run); [space] toggles it when
  // `autoplayMs` is set, and any gate halt or end-of-steps flips it back off.
  playing = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  // The advancement cue line (G10): the transport keys + "[enter] continue · [tab] message tutor".
  private readonly cueLineView: TextRenderable;
  // Latched so a rapid double-[enter] emits the continue wake once.
  private continued = false;
  // The gate-checkpoint notice (G3): shown when forward travel is held at a gate step the transport
  // refuses to fold past (the wrapped scene carries a gate but the transport has no daemon to attempt
  // against). Empty otherwise.
  private readonly gateNotice: TextRenderable;

  constructor(
    ctx: RenderContext,
    private readonly props: AnimationTransportProps,
    // The explicit-continue wake (G10/G11): the learner pages/plays tokenlessly, then [enter] emits a
    // widget_continue so the agent renders the next step. Absent on a non-live mount (the transport
    // still pages; only the continue is inert).
    private readonly onContinue?: () => void,
  ) {
    super(ctx, {
      id: "animation-transport",
      border: true,
      borderColor: theme.border,
      title: "transport",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
      focusedBorderColor: theme.accent,
    });
    this.stepCount = props.scene.steps?.length ?? 0;
    this.scrubbable = props.scrubbable ?? true;

    this.positionLine = new TextRenderable(ctx, { content: "" });
    this.add(this.positionLine);
    // The body is a renderer-local SceneRenderable (no gate wiring here — the prefab seam carries no
    // Dispatch client; a gated walkthrough is mounted as a live Scene, not through this wrapper).
    // A Scene that fails to construct degrades to the text outline below, so the transport always
    // shows something.
    let body: SceneRenderable | undefined;
    try {
      body = new SceneRenderable(ctx, props.scene, undefined, props.restore?.step);
    } catch {
      body = undefined;
    }
    this.scene = body;
    if (body) this.add(body);
    else this.add(outlineText(ctx, props.scene));

    this.statusLine = new TextRenderable(ctx, { content: "" });
    this.add(this.statusLine);
    // The gate checkpoint notice (G3): sits between the status line and the cue, empty until forward
    // travel is held at a gate step.
    this.gateNotice = new TextRenderable(ctx, { content: "" });
    this.add(this.gateNotice);
    // The consistent advancement cue (G10): an exploratory widget has no answer to grade, so the cue
    // tells the learner to explore then [enter] to continue, and always keeps "[tab] message tutor"
    // reachable+discoverable while the transport holds focus.
    this.cueLineView = new TextRenderable(ctx, {
      content: cueLine(exploratoryCue(props.continueCue)),
    });
    this.add(this.cueLineView);

    if (props.restore?.playing && props.autoplayMs) this.play();
    this.repaint();
    this.onKeyDown = (k) => this.handleKey(k);
  }

  // The step the body is folded to (-1 = base), read from the SceneRenderable so position is a
  // single source of truth. Without a body (degraded) it is always the base.
  get step(): number {
    return this.scene?.step ?? -1;
  }

  private handleKey(k: KeyEvent): void {
    if (k.name === "space") {
      // [space] toggles autoplay when a dwell is set; otherwise it single-steps forward (the same
      // "advance" affordance the learner expects, just without a timer).
      if (this.props.autoplayMs) this.togglePlay();
      else this.stepForward();
      return;
    }
    // Arrows only for stepping — [n]/[p] deliberately unbound so [n] keeps its lesson-wide meaning
    // ("next part" on a completed activity) instead of being shadowed by a widget-local step.
    if (k.name === "right") {
      this.pause();
      this.stepForward();
    } else if (k.name === "left") {
      this.pause();
      this.stepBackward();
    } else if (k.name === "return") {
      // The explicit continue (G10/G11): paging/scrubbing stays tokenless; only this [enter] emits the
      // widget_continue wake, once (latched), so the agent renders the next step.
      if (this.continued) return;
      this.continued = true;
      this.pause();
      this.onContinue?.();
    }
  }

  private stepForward(): void {
    if (!this.scene) return;
    // G3: refuse to fold PAST a gate step — the gate at step g guards advancing g→g+1, so a forward
    // move while sitting ON a gated step is held here. The body has no daemon to attempt against, so
    // the transport never reveals the gated step; it surfaces the checkpoint and the learner must
    // reach the live gated Scene to cross. Backward moves never hit this.
    if (this.gateAt(this.scene.step)) {
      this.showGateCheckpoint(this.scene.step);
      return;
    }
    this.clearGateCheckpoint();
    this.scene.next();
    // settle the (renderer-local, synchronous) fold, then repaint the readout
    this.repaint();
  }

  private stepBackward(): void {
    if (!this.scene) return;
    // Backward scrub honors the scrubbable affordance; a gate never blocks backward travel (G3).
    if (!this.scrubbable) return;
    this.clearGateCheckpoint();
    this.scene.prev();
    this.repaint();
  }

  private togglePlay(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  private play(): void {
    if (!this.props.autoplayMs || !this.scene) return;
    this.playing = true;
    this.repaint();
    this.scheduleTick();
  }

  pause(): void {
    this.playing = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.repaint();
  }

  private scheduleTick(): void {
    if (!this.playing || !this.props.autoplayMs || !this.scene) return;
    this.timer = setTimeout(() => {
      if (!this.playing || !this.scene) return;
      // G3: a gate step ahead halts autoplay — route through stepForward so the same checkpoint
      // refusal+notice fires (the engagement precondition wins over the transport, ADR-0011 §3f).
      if (this.gateAt(this.scene.step)) {
        this.showGateCheckpoint(this.scene.step);
        this.pause();
        return;
      }
      const before = this.scene.step;
      this.scene.next();
      const after = this.scene.step;
      this.repaint();
      // Halt at the end (the body folded the last step) — the learner must act to continue.
      if (after === before || after >= this.stepCount - 1) {
        this.pause();
        return;
      }
      this.scheduleTick();
    }, this.props.autoplayMs);
  }

  private repaint(): void {
    this.positionLine.content = this.renderPosition();
    this.statusLine.content = this.renderStatus();
  }

  // G3: does step `index` carry a gate? A gate at step g guards advancing PAST it (g→g+1), so the
  // transport blocks a forward fold while sitting on a gated step. -1 (base) is never gated.
  private gateAt(index: number): boolean {
    if (index < 0) return false;
    return (this.props.scene.steps ?? [])[index]?.gate !== undefined;
  }

  // Surface the held-at-gate checkpoint (G3): the transport refuses to reveal past this gate because
  // it has no daemon to attempt against. The notice names the gate's Item so the learner knows a
  // prediction is owed, and points them back (the live gated Scene is where they can attempt-and-cross).
  private showGateCheckpoint(index: number): void {
    const item = (this.props.scene.steps ?? [])[index]?.gate?.item;
    this.gateNotice.content = {
      chunks: [
        fg(theme.accent)("checkpoint — "),
        dim(`predict before the reveal${item ? ` (${item})` : ""}; [←] back to review`),
      ],
    } as StyledText;
  }

  private clearGateCheckpoint(): void {
    this.gateNotice.content = "";
  }

  private renderPosition(): StyledText {
    const pos = this.step; // -1..stepCount-1
    const filled = pos + 1; // 0..stepCount
    // A scrub bar of stepCount cells: filled cells up to the current step, a ▶ head, the rest dim.
    const cells: string[] = [];
    for (let i = 0; i < this.stepCount; i++) {
      cells.push(i < filled - 1 ? "━" : i === filled - 1 ? "▶" : "─");
    }
    const bar = this.scrubbable ? cells.join("") : "";
    const label = `${filled}/${this.stepCount}`;
    return {
      chunks: [fg(theme.accent)(`${label} `), dim(bar)],
    } as StyledText;
  }

  private renderStatus(): StyledText {
    const last = this.step >= this.stepCount - 1;
    const play = this.props.autoplayMs
      ? this.playing
        ? "[space] pause"
        : "[space] play"
      : "[space] step";
    // The footer names exactly what is bound: arrow stepping only ([n] belongs to the lesson's
    // "next part" vocabulary, never to a widget-local step).
    const nav = last ? "[←] back" : "[→] next  [←] back";
    return { chunks: [dim(`${play}  ${nav}`)] } as StyledText;
  }

  // Stop any pending autoplay timer when the widget is torn down (a re-mount / session end), so a
  // dangling tick never fires against a destroyed body.
  override destroyRecursively(): void {
    if (this.timer) clearTimeout(this.timer);
    super.destroyRecursively();
  }
}

function outlineText(ctx: RenderContext, scene: Scene): TextRenderable {
  return new TextRenderable(ctx, {
    wrapMode: "none",
    content: { chunks: [fg(theme.text)(transportMarkdown({ version: 1, scene }))] } as StyledText,
  });
}

// Mechanical markdown degradation for the transport (the bottom of the ladder): the wrapped Scene's
// text outline (the interpreter's own mechanical rule, which already withholds content past an
// unattempted gate), framed as the still backdrop the transport would have paged. No model, no
// timer; it always succeeds. Exported so the degrade-to-markdown landing is assertable.
export function transportMarkdown(props: AnimationTransportProps): string {
  return sceneTextOutline(props.scene);
}

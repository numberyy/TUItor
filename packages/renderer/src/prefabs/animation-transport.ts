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

// Animation-transport Prefab (slice R3; catalog §4 — play/pause/scrub/step over any Scene). A
// learner-paced wrapper around a Scene's authored steps: the body is a SceneRenderable (TRUE reuse —
// it already owns the step fold, the gate round-trip, and the text-outline degrade), and the
// transport adds the play/pause/scrub/step affordance + a position readout above it. The learner
// drives it: [space] plays/pauses, n/[right] steps forward, p/[left] steps back, and a scrub bar
// shows where in the steps they are.
//
// Never auto-run faster than comprehension (§3f): autoplay is OPT-IN (`autoplayMs`, a per-step dwell)
// and always pausable, and it HALTS at a gate step — the engagement precondition wins over the
// transport. A scene with no `autoplayMs` is step-only (the default); a non-scrubbable scene hides
// the scrub affordance but the body's own gate still guards forward travel. Determinism: the
// default mount and every golden frame are learner-paced (no timer fires), so a frame is a pure
// function of the props + the paged-to step. The ladder lands: an unrenderable Scene degrades inside
// the SceneRenderable to its text outline, and a transport that cannot mount one at all falls to the
// markdown outline (transportMarkdown).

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
  mount({ ctx, props }) {
    return new AnimationTransportRenderable(ctx, props);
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

  constructor(
    ctx: RenderContext,
    private readonly props: AnimationTransportProps,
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
    if (k.name === "n" || k.name === "right") {
      this.pause();
      this.stepForward();
    } else if (k.name === "p" || k.name === "left") {
      this.pause();
      this.stepBackward();
    }
  }

  private stepForward(): void {
    if (!this.scene) return;
    this.scene.next();
    // settle the (renderer-local, synchronous) fold, then repaint the readout
    this.repaint();
  }

  private stepBackward(): void {
    if (!this.scene) return;
    // Backward scrub honors the scrubbable affordance; the body's own gate never blocks backward.
    if (!this.scrubbable) return;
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
      const before = this.scene.step;
      this.scene.next();
      const after = this.scene.step;
      this.repaint();
      // Halt at a gate (the body refused to advance, so the position did not move) or at the end:
      // the engagement precondition wins over the transport — the learner must act to continue.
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
    const nav = last ? "[p] back" : "[n] next  [p] back";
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

import {
  BoxRenderable,
  bold,
  dim,
  fg,
  type KeyEvent,
  type Renderable,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import {
  applyScenePatch,
  type Manipulable,
  type ManipulableParamProps,
  type Scene,
  sceneTextOutline,
} from "@tuitor/schemas";
import { type PrefabDef, prefabManifest } from "../prefab";
import { SceneRenderable } from "../scene";
import { theme } from "../theme";
import { cueLine, exploratoryCue } from "./cue";

// Manipulable-parameter Prefab (slice R3; catalog §4 — the PhET / Ciechanowski "drag and watch").
// One or more numeric parameters the learner adjusts, each redrawing a bound Scene live. Because the
// agent is out of the render loop, the redraw cannot call back to the model: the patches are AUTHORED
// UP FRONT (ParamBinding {param, at, patch}), keyed by a discrete value on each parameter's range.
// On every adjustment the renderer folds the base Scene through every binding whose `at` matches a
// snapped parameter value, in array order (deterministic composition), and re-renders the body — a
// parameter with no matching patch leaves the Scene at its base (never a crash).
//
// Drive: [tab] / up-down moves between sliders, left/right (or -/+) nudges the focused slider by its
// step (clamped to [min,max], snapped to the grid). The body is a SceneRenderable (true reuse — it
// owns the drawing + the text-outline degrade). The "dot on the loss surface" (G12) falls straight
// out of this seam: a binding's patch can target an embedded heatmap's `cursor` ({row,col}), so as the
// slider walks, the renderer rings a VISIBLE cell that moves across the surface — synced to the value,
// not a separate code path. Determinism: a frame is a pure function of the props
// + the slider positions, so golden frames (base + a moved-slider frame) snapshot stably. The ladder
// lands: an un-foldable patch leaves the body at the last good Scene; a Scene that cannot render at
// all degrades inside the SceneRenderable to its outline, and a body that cannot mount falls to the
// markdown outline (manipulableMarkdown).

export type { ManipulableParamProps } from "@tuitor/schemas";

export const manipulableParamPrefab: PrefabDef<ManipulableParamProps> = {
  manifest: prefabManifest({
    name: "manipulable-param",
    description:
      "Sliders the learner drags, each redrawing a bound scene live from pre-authored patches.",
    propsSchema: {
      type: "object",
      properties: {
        scene: { type: "object" },
        params: { type: "array", items: { type: "object" } },
        bindings: { type: "array", items: { type: "object" } },
      },
      required: ["version", "scene", "params", "bindings"],
    },
    events: [],
  }),
  mount({ ctx, props, onContinue }) {
    return new ManipulableParamRenderable(ctx, props, onContinue);
  },
};

class ManipulableParamRenderable extends BoxRenderable {
  // The live parameter positions by id, snapped to each param's grid. The single source of truth for
  // the bound redraw; public-readable so a warm-resume restore can be asserted.
  readonly values: Map<string, number>;
  // The focused slider index (which one the nudge keys move). Public for tests.
  focusIndex = 0;
  private readonly sliderLines: TextRenderable[] = [];
  private readonly bodyHost: BoxRenderable;
  private scene: SceneRenderable | undefined;
  // Latched so a rapid double-[enter] emits the continue wake once (an exploratory continue is a
  // one-shot advance, not a repeatable action).
  private continued = false;

  constructor(
    ctx: RenderContext,
    private readonly props: ManipulableParamProps,
    // The explicit-continue wake (G10/G11): the learner explores tokenlessly, then [enter] emits a
    // widget_continue so the agent renders the next step. Absent on a non-live mount (the slider still
    // drags; only the continue is inert). The handle + clock live in the live driver's closure.
    private readonly onContinue?: () => void,
  ) {
    super(ctx, {
      id: "manipulable-param",
      border: true,
      borderColor: theme.border,
      title: "manipulate",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
      focusedBorderColor: theme.accent,
    });
    // Seed positions from each param's `value`, overridden by any warm-resume restore (ADR-0013),
    // each snapped/clamped to the grid so a stray restored value can never sit off-grid.
    this.values = new Map(props.params.map((p) => [p.id, snap(p, p.value)]));
    for (const r of props.restore?.values ?? []) {
      const p = props.params.find((q) => q.id === r.id);
      if (p) this.values.set(p.id, snap(p, r.value));
    }

    const sliders = new BoxRenderable(ctx, { flexDirection: "column", width: "100%" });
    for (const _ of props.params) {
      const line = new TextRenderable(ctx, { content: "" });
      this.sliderLines.push(line);
      sliders.add(line);
    }
    this.add(sliders);

    this.bodyHost = new BoxRenderable(ctx, { flexDirection: "column", width: "100%" });
    this.add(this.bodyHost);
    // The slider-drive keys, then the consistent advancement cue (G10): an exploratory widget has no
    // answer to grade, so the cue tells the learner to explore then [enter] to continue, and always
    // keeps "[tab] message tutor" reachable+discoverable while the widget holds focus.
    this.add(
      new TextRenderable(ctx, {
        content: { chunks: [dim("[↑↓] pick slider   [←→ / -+] adjust")] } as StyledText,
      }),
    );
    this.add(new TextRenderable(ctx, { content: cueLine(exploratoryCue(props.continueCue)) }));

    this.redrawSliders();
    this.redrawBody();
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private handleKey(k: KeyEvent): void {
    if (k.name === "up" || (k.name === "tab" && k.shift)) {
      this.focusIndex = (this.focusIndex - 1 + this.props.params.length) % this.props.params.length;
      this.redrawSliders();
    } else if (k.name === "down" || k.name === "tab") {
      this.focusIndex = (this.focusIndex + 1) % this.props.params.length;
      this.redrawSliders();
    } else if (k.name === "left" || k.name === "-") {
      this.nudge(-1);
    } else if (k.name === "right" || k.name === "+" || k.name === "=") {
      this.nudge(1);
    } else if (k.name === "return") {
      // The explicit continue (G10/G11): exploration is tokenless (the nudges stay client-side); only
      // this [enter] emits the widget_continue wake, once (latched), so the agent renders the next step.
      if (this.continued) return;
      this.continued = true;
      this.onContinue?.();
    }
  }

  private nudge(dir: number): void {
    const p = this.props.params[this.focusIndex];
    if (!p) return;
    const cur = this.values.get(p.id) ?? p.value;
    const next = snap(p, cur + dir * p.step);
    if (next === cur) return;
    this.values.set(p.id, next);
    this.redrawSliders();
    this.redrawBody();
  }

  private redrawSliders(): void {
    this.props.params.forEach((p, i) => {
      const line = this.sliderLines[i];
      if (line)
        line.content = renderSlider(p, this.values.get(p.id) ?? p.value, i === this.focusIndex);
    });
  }

  // Recompute the bound Scene from the base + every matching binding's patch (in array order), then
  // remount the body. A patch that fails to fold is skipped (it leaves the Scene at the prior good
  // state) — never a crash. A Scene that cannot construct a SceneRenderable degrades to the outline.
  private redrawBody(): void {
    const folded = this.foldedScene();
    this.bodyHost.getChildren().forEach((c) => {
      this.bodyHost.remove(c.id);
      (c as Renderable).destroyRecursively();
    });
    this.scene = undefined;
    try {
      this.scene = new SceneRenderable(this.ctx, folded);
      this.bodyHost.add(this.scene);
    } catch {
      this.bodyHost.add(
        new TextRenderable(this.ctx, {
          wrapMode: "none",
          content: { chunks: [fg(theme.text)(sceneTextOutline(folded))] } as StyledText,
        }),
      );
    }
  }

  // The current bound Scene: the base folded through every binding whose `at` matches the snapped
  // value of its named parameter, applied in array order. Exported logic lives in foldBindings so the
  // composition is testable without a renderer.
  private foldedScene(): Scene {
    return foldBindings(this.props, this.values);
  }
}

// Snap a value to the param's grid: clamp to [min,max], then round to the nearest `step` from `min`.
function snap(p: Manipulable, v: number): number {
  const clamped = Math.max(p.min, Math.min(p.max, v));
  const steps = Math.round((clamped - p.min) / p.step);
  const snapped = p.min + steps * p.step;
  // Guard the float drift the multiply can introduce so an `at` match in foldBindings stays exact.
  return Math.max(p.min, Math.min(p.max, Number(snapped.toFixed(6))));
}

const SLIDER_W = 20;

function renderSlider(p: Manipulable, value: number, focused: boolean): StyledText {
  const t = p.max > p.min ? (value - p.min) / (p.max - p.min) : 0;
  const head = Math.max(0, Math.min(SLIDER_W - 1, Math.round(t * (SLIDER_W - 1))));
  const track: TextChunk[] = [];
  for (let i = 0; i < SLIDER_W; i++) {
    if (i === head) track.push(bold(fg(theme.accent)("●")));
    else track.push(i < head ? fg(theme.accent)("━") : fg(theme.border)("─"));
  }
  const unit = p.unit ? ` ${p.unit}` : "";
  const label = `${focused ? "▸ " : "  "}${p.label}`;
  return {
    chunks: [
      focused ? bold(fg(theme.title)(label)) : fg(theme.muted)(label),
      plain("  ["),
      ...track,
      plain("] "),
      fg(theme.text)(`${value}${unit}`),
    ],
  } as StyledText;
}

function plain(s: string): TextChunk {
  return fg(theme.text)(s);
}

// Fold the base Scene through the bindings that match the current parameter positions, in array
// order (deterministic composition). A binding matches when its `at` equals the snapped value of its
// named parameter. A patch that fails to apply is skipped (the Scene stays at the prior good state)
// — never a partial tree. Pure: a function of the props + positions, so the composition is testable
// without a renderer and the redraw is reproducible.
export function foldBindings(props: ManipulableParamProps, values: Map<string, number>): Scene {
  let scene = props.scene;
  for (const b of props.bindings) {
    if (values.get(b.param) !== b.at) continue;
    const applied = applyScenePatch(scene, b.patch);
    if (applied.ok) scene = applied.value;
  }
  return scene;
}

// Mechanical markdown degradation (the bottom of the ladder for the manipulable): the slider readout
// (each parameter, its range, and where it sits) plus the bound Scene's text outline at the current
// positions. No model; it always succeeds. Exported so the degrade-to-markdown landing is assertable.
export function manipulableMarkdown(
  props: ManipulableParamProps,
  values?: Map<string, number>,
): string {
  const pos = values ?? new Map(props.params.map((p) => [p.id, p.value]));
  const out: string[] = ["**manipulate**"];
  for (const p of props.params) {
    const v = pos.get(p.id) ?? p.value;
    out.push(
      `- ${p.label}: ${v}${p.unit ? ` ${p.unit}` : ""} (range ${p.min}–${p.max} step ${p.step})`,
    );
  }
  out.push("", sceneTextOutline(foldBindings(props, pos)));
  return out.join("\n");
}

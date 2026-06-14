import type { BoxRenderable } from "@opentui/core";
import type { Scene } from "@tuitor/schemas";
import { type PrefabDef, prefabManifest } from "../prefab";
import { mountScene } from "../scene";

// Scene Prefab: a first-class mountable form that wraps a single Scene and renders it through the
// Scene interpreter (adaptive-canvas R1). This is how a data visual — a chart, a heatmap, a
// timeline, a comparison table, or any catalog node — reaches the live Canvas WITHOUT the agent
// authoring a full Canvas-mounted Scene: it mounts `{kind:"prefab", name:"scene", props:{scene}}`
// and the registry/driver path it already trusts validates the props, then the interpreter draws
// the node deterministically. Reuse, never duplicate — `mountScene` owns every drawing rule AND
// the T2 degradation ladder (a node that throws lands on the mechanical text outline, never a
// crash), so this prefab is the thinnest possible adapter from the prefab seam to the interpreter.
// It is display-only (no `restore`, no gate — a stepped/gated walkthrough is the animation
// transport's job): the prefab is the still-frame mount of a visual the tutor draws inline.

export type ScenePrefabProps = { scene: Scene };

export const scenePrefab: PrefabDef<ScenePrefabProps> = {
  manifest: prefabManifest({
    name: "scene",
    description: "A canvas visual (chart, heatmap, timeline, comparison table, or any scene node).",
    propsSchema: { type: "object", properties: { scene: { type: "object" } }, required: ["scene"] },
    events: [],
  }),
  mount({ ctx, props }): BoxRenderable {
    return mountScene(ctx, props.scene);
  },
};

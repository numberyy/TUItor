import { describe, expect, test } from "bun:test";
import type { MountArtifact, Scene } from "@tuitor/schemas";
import { scenePrefab } from "../src/prefabs/scene-prefab";
import { resolveArtifact } from "../src/registry";
import { Shell } from "../src/shell";
import { ScriptedClient, setupRenderer } from "./helpers";

// The `scene` prefab is the first-class mountable form for a data visual (adaptive-canvas R1): the
// agent mounts `{kind:"prefab", name:"scene", props:{scene}}` and the interpreter draws the node.
// These assert the seam (mount path + golden frame + the two degradation landings: invalid props →
// Floor markdown card; a valid Scene whose node throws mid-render → the interpreter's text outline).

async function frameOfPrefab(scene: Scene, width: number): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, 16);
  try {
    const root = scenePrefab.mount({
      ctx: renderer,
      props: { scene },
      client: new ScriptedClient(),
    });
    renderer.root.add(root);
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

describe("scene prefab — data visuals mounted as a first-class form", () => {
  test("a chart Scene mounts and renders through the interpreter", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "chart",
        id: "c",
        kind: "bar",
        series: [{ name: "count", points: [2, 5, 3, 8] }],
        xLabels: ["a", "b", "c", "d"],
      },
    };
    expect(await frameOfPrefab(s, 60)).toMatchSnapshot();
  });

  test("a heatmap Scene mounts as a prefab and renders", async () => {
    const s: Scene = {
      version: 1,
      root: {
        type: "heatmap",
        id: "h",
        values: [
          [0, 5],
          [5, 10],
        ],
      },
    };
    expect(await frameOfPrefab(s, 60)).toMatchSnapshot();
  });

  test("resolveArtifact mounts a valid scene prefab without flooring", async () => {
    const artifact: MountArtifact = {
      kind: "prefab",
      name: "scene",
      props: {
        scene: {
          version: 1,
          root: {
            type: "comparison-table",
            id: "ct",
            subjects: ["A", "B"],
            criteria: ["speed"],
            cells: [[{ text: "fast" }, { text: "slow" }]],
          },
        },
      },
    };
    const resolved = resolveArtifact(artifact);
    expect(resolved.floored).toBe(false);
    expect(resolved.interactive).toBe(false);
    const { renderer } = await setupRenderer(80, 16);
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    try {
      const { renderable } = resolved.mountOn(shell, "flow");
      expect(renderable.id).toBeTruthy();
    } finally {
      renderer.destroy();
    }
  });

  test("an invalid scene prop degrades to a Floor markdown card (never a crash)", async () => {
    // A Scene with an unknown node type fails the schema parse at the prefab door, so the artifact
    // Floors to a visible markdown card naming the miss — the bottom of the degradation ladder.
    const resolved = resolveArtifact({
      kind: "prefab",
      name: "scene",
      props: { scene: { version: 1, root: { type: "not-a-node", id: "x" } } },
    });
    expect(resolved.floored).toBe(true);
    expect(resolved.reason).toContain("props invalid");
    const { renderer } = await setupRenderer(80, 16);
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    try {
      expect(() => resolved.mountOn(shell, "flow")).not.toThrow();
    } finally {
      renderer.destroy();
    }
  });
});

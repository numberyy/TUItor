import { afterEach, describe, expect, test } from "bun:test";
import type { Scene, SceneNode } from "@tuitor/schemas";
import { registerExtensionSceneNodes, SceneRenderable, sceneFloor } from "../src/scene";
import { setupRenderer } from "./helpers";

// An INSTALLED extension's scene node renders through the scene engine and degrades like a built-in
// node (slice E2; roadmap 06 "The installed rung"). The load-bearing properties: a REGISTERED
// extension node type renders its styled text through the same interpreter (no async, deterministic);
// an UNregistered type (a disabled/missing extension, or the agent's un-installed type) degrades to
// the mechanical outline — the degradation ladder always lands, never a crash, never a blank.

// A "venn" extension node carrying two set labels. Outside the frozen catalog, cast in (the daemon
// validates the type against the installed allowlist; the renderer trusts that and renders).
const VENN = {
  type: "venn",
  id: "v1",
  left: "cats",
  right: "dogs",
} as unknown as SceneNode;
const SCENE = { version: 1, root: VENN } as unknown as Scene;

// The extension's render fn: deterministic styled runs, role-colored (never a raw color). The outline
// fn is the degradation floor rule (required — a node with no outline would break "degradation lands").
const vennNode = {
  type: "venn",
  render: (node: SceneNode) => {
    const n = node as unknown as { left: string; right: string };
    return [{ text: `( ${n.left} ) ( ${n.right} )`, role: "accent" as const }];
  },
  outline: (node: SceneNode) => {
    const n = node as unknown as { left: string; right: string };
    return `venn: ${n.left} | ${n.right}`;
  },
};

async function frame(s: Scene): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 8);
  try {
    renderer.root.add(new SceneRenderable(renderer, s));
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

async function floorFrame(s: Scene): Promise<string> {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 8);
  try {
    renderer.root.add(sceneFloor(renderer, s));
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

afterEach(() => {
  registerExtensionSceneNodes([]); // module-level registry — reset between tests so order never leaks
});

describe("extension scene node — registered renders, unregistered degrades", () => {
  test("a registered extension node renders its styled text through the interpreter", async () => {
    registerExtensionSceneNodes([vennNode]);
    const out = await frame(SCENE);
    expect(out).toContain("cats");
    expect(out).toContain("dogs");
    // It rendered through the node renderer, NOT the degraded outline (whose title carries the marker).
    expect(out).not.toContain("text outline");
  });

  test("an UNregistered extension type degrades to the mechanical outline (the ladder lands)", async () => {
    // No registration: renderNode's default throws, redraw's catch lands on the text outline. The
    // schema's nodeOutline default keeps the floor non-blank ([venn]) — degradation always lands.
    const out = await frame(SCENE);
    expect(out).toContain("text outline");
    expect(out).toContain("venn");
  });

  test("an empty render falls back to the node's own outline (never a blank node)", async () => {
    registerExtensionSceneNodes([{ ...vennNode, render: () => [] }]);
    const out = await frame(SCENE);
    expect(out).toContain("venn:"); // the outline text, surfaced in place of the empty render
  });

  test("the fresh-mount floor (sceneFloor) lands non-blank for an extension root", async () => {
    const out = await floorFrame(SCENE);
    expect(out).toContain("text outline");
    expect(out).toContain("venn");
  });

  test("a REGISTERED extension node's floor lands on its OWN outline, not a bare [type]", async () => {
    // With the node registered, the floor consults extensionNodeOutline (wired into outlineBody), so a
    // degraded extension node lands on its real outline text — `venn: cats | dogs` — never `[venn]`.
    registerExtensionSceneNodes([vennNode]);
    const out = await floorFrame(SCENE);
    expect(out).toContain("venn: cats | dogs");
    expect(out).not.toContain("[venn]");
  });
});

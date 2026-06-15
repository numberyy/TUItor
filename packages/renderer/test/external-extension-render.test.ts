import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  ComponentLibrary,
  ExtensionRegistry,
  grade,
  type InstallConfirm,
  openDb,
} from "@tuitor/daemon";
import type { Scene, SceneNode } from "@tuitor/schemas";
import { registerExtensionSceneNodes, SceneRenderable, sceneFloor } from "../src/scene";
import { setupRenderer } from "./helpers";

// The v1.0 exit-criterion #1 acceptance, end to end across BOTH seams (roadmap 06 "The installed
// rung"): an extension written OUTSIDE the package workspace, LOADED through the real loader, both
// (a) grades a real attempt through the Grader seam AND (b) renders through the scene engine. The
// daemon-side test (daemon/external-extension.test.ts) proves the loader lands the contributions at
// the installed rung and carries the callables; the renderer-side test (extension-scene-node.test.ts)
// proves an extension node renders — but with an INLINE node, not the loaded module. This is the one
// test that joins them: it imports the REAL reference extension's modules via the loader and drives
// those exact loaded callables through the real Grader and the real SceneRenderable + captureCharFrame.
// If this passes, a third party's extension — its actual on-disk grader.js and venn.js — works against
// the published surface from the install act through to a grade and a rendered frame.
//
// This lives in the renderer package because it is the only one that depends on BOTH @tuitor/daemon
// (the loader + Grader) and the renderer's scene engine — matching the architecture (the renderer is a
// daemon client; the daemon never depends on the renderer).

const EXT_DIR = join(import.meta.dir, "..", "..", "..", "examples", "external-extension");
const ACCEPT: InstallConfirm = () => true;

// Install the real out-of-repo extension through the real loader (real loadModule + readSource — no
// fixture injection, no inline doubles) and return its live registry. The install act (the confirm
// returning true) is the human's trust act placing the contributions at the installed rung.
async function installReference(): Promise<ExtensionRegistry> {
  const db = openDb(":memory:");
  const reg = new ExtensionRegistry(db, new ComponentLibrary(db, () => 1000, false), () => 1000);
  const result = await reg.install(EXT_DIR, ACCEPT);
  expect(result.ok).toBe(true);
  return reg;
}

afterEach(() => {
  registerExtensionSceneNodes([]); // module-level registry — reset so one test never leaks into the next
});

describe("examples/external-extension — loaded modules grade and render end to end (exit #1)", () => {
  test("the loaded Grader grades a real cloze attempt through the one Grader seam", async () => {
    const reg = await installReference();
    // The exact path gradeExtensionAttempt takes: route the `extension` GradeInput through grade() with
    // the loader's in-memory lookup. The callable is the reference extension's real grader.js — nothing
    // inline.
    const lookup = reg.graderLookup();
    const good = grade(
      { graderType: "extension", type: "regex", response: "42", body: { blanks: ["\\d+"] } },
      lookup,
    );
    const miss = grade(
      { graderType: "extension", type: "regex", response: "nope", body: { blanks: ["\\d+"] } },
      lookup,
    );
    expect(good.graded && good.report.fsrsGrade).toBe("good");
    expect(miss.graded && miss.report.fsrsGrade).toBe("again");
  });

  test("the loaded scene node renders its real styled text through the SceneRenderable", async () => {
    const reg = await installReference();
    // Hand the renderer the LOADED render/outline callables (the reference extension's real venn.js),
    // exactly as the live driver does at session start from the daemon's enabled-extension set.
    const venn = reg.sceneNodeFor("venn");
    expect(venn).toBeDefined();
    if (!venn) return;
    registerExtensionSceneNodes([{ type: venn.type, render: venn.render, outline: venn.outline }]);

    const scene = {
      version: 1,
      root: { type: "venn", id: "v1", left: "cats", right: "dogs" },
    } as unknown as Scene;
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 8);
    try {
      renderer.root.add(new SceneRenderable(renderer, scene));
      await renderOnce();
      const out = captureCharFrame();
      // venn.js renders `( cats ∩ dogs )` — assert the real set labels rendered, through the node
      // renderer (NOT the degraded outline, whose title carries the "text outline" marker).
      expect(out).toContain("cats");
      expect(out).toContain("dogs");
      expect(out).not.toContain("text outline");
    } finally {
      renderer.destroy();
    }
  });

  test("the loaded scene node degrades to its real outline when not registered (the ladder lands)", async () => {
    // Prove no auto-trust at the render seam either: a `venn` Scene with the extension NOT registered
    // (a disabled/missing extension, or the agent's un-installed type) degrades to the mechanical text
    // outline — degradation always lands, never a blank, never a crash. The reference extension is still
    // installed in the loader; we simply do not hand its node to the renderer.
    await installReference();
    const scene = {
      version: 1,
      root: { type: "venn", id: "v1", left: "cats", right: "dogs" },
    } as unknown as Scene;
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 8);
    try {
      renderer.root.add(sceneFloor(renderer, scene));
      await renderOnce();
      const out = captureCharFrame();
      expect(out).toContain("text outline");
      expect(out).toContain("venn");
    } finally {
      renderer.destroy();
    }
  });

  test("the loaded outline callable is exercised when the registered node renders empty (no blank node)", async () => {
    const reg = await installReference();
    const venn = reg.sceneNodeFor("venn");
    if (!venn) return;
    // Register the real outline but force an empty render: the renderer falls back to venn.js's real
    // outline text ("venn: cats ∩ dogs"), so a contributed node that produces nothing still lands on its
    // own floor — the degradation mandate holds inside a loaded extension node.
    const outline = venn.outline as (n: SceneNode) => string;
    registerExtensionSceneNodes([{ type: venn.type, render: () => [], outline }]);
    const scene = {
      version: 1,
      root: { type: "venn", id: "v1", left: "cats", right: "dogs" },
    } as unknown as Scene;
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 8);
    try {
      renderer.root.add(new SceneRenderable(renderer, scene));
      await renderOnce();
      expect(captureCharFrame()).toContain("venn:"); // the loaded outline text, in place of the empty render
    } finally {
      renderer.destroy();
    }
  });
});

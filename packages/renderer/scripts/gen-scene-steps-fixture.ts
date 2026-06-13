import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Scene, Scene as SceneSchema, sceneAtStep } from "@tuitor/schemas";

// Regenerate the renderer's scene-stepping fixture: a small stepped Scene plus the folded text
// at each step, used by scene-steps-replay.test.ts to verify renderer-local step navigation
// replays deterministically (v0.2 step 1). Steps are renderer-local (no Dispatch), so this
// fixture is the recorded scene + its expected fold sequence — the analogue of the playback
// fixture for the no-agent step path. Regenerate with
// `bun run scripts/gen-scene-steps-fixture.ts` from packages/renderer; the script runs biome
// itself so the output is byte-identical every time (same convention as the playback fixture).
// CI diffs the checked-in fixture; never hand-edit it.

const OUT = join(import.meta.dir, "..", "test", "fixtures", "scene-steps.json");

const scene: Scene = SceneSchema.parse({
  version: 1,
  root: {
    type: "code",
    id: "walk",
    language: "rust",
    source: 'let s = String::from("hi");\nlet t = s;\nprintln!("{}", s);',
    gutter: [{ line: 1, text: "s owns the String" }],
  },
  steps: [
    {
      name: "move",
      patch: [
        { op: "add", path: "/root/highlight", value: [{ line: 2 }] },
        { op: "add", path: "/root/gutter/-", value: { line: 2, text: "ownership moves to t" } },
      ],
    },
    {
      name: "predict-the-error",
      patch: [{ op: "add", path: "/root/highlight/-", value: { line: 3 } }],
      gate: { item: "predict-use-after-move" },
    },
    {
      name: "reveal-error",
      patch: [
        { op: "add", path: "/root/gutter/-", value: { line: 3, text: "error: s was moved" } },
      ],
    },
  ],
});

// The recorded fold sequence: the scene's source-line count at each step index (-1 = base
// through the last step). A faithful replay produces exactly this; the test asserts it.
const folds: { step: number; ok: boolean; sourceLines: number; gutterCount: number }[] = [];
const stepCount = scene.steps?.length ?? 0;
for (let i = -1; i < stepCount; i++) {
  const at = sceneAtStep(scene, i);
  folds.push({
    step: i,
    ok: at.ok,
    sourceLines:
      at.ok && at.value.root.type === "code" ? at.value.root.source.split("\n").length : 0,
    gutterCount: at.ok && at.value.root.type === "code" ? (at.value.root.gutter?.length ?? 0) : 0,
  });
}

writeFileSync(OUT, `${JSON.stringify({ scene, folds }, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote scene-stepping fixture (${folds.length} folds) to ${OUT}`);

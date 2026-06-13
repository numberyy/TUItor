import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordCanvasSession } from "../test/helpers";

// Regenerate the live native-session-loop recorded fixture (live-session loop design): drive the
// full canvas-mutating vocabulary the daemon pushes to a live renderer — startAgent, mount a
// prefab, mount + patch a gated Scene, advanceStep across the gate, unmount — plus the gate
// attempt that licenses the crossing. Read the journal back and write it as readable JSON. The
// fixture is the integration test for the canvas-push seam, replayed in verification mode in CI
// (the pushes derive from the journaled calls, so re-driving reproduces canvas state). Checked in,
// deterministic. Run from packages/daemon:
//   bun run scripts/gen-canvas-fixture.ts

const OUT = join(import.meta.dir, "..", "test", "fixtures", "canvas-fix.json");

const d = new Dispatch(openDb(":memory:"));
recordCanvasSession(d);
const entries = d.journal.all();
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

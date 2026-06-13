import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "@tuitor/daemon";
import { recordFullLoop } from "../test/helpers";

// Regenerate the full user-facing loop fixture (build-order step 10): learn → teach → exit
// ticket → resume, the whole arc the CLI drives, recorded across two Sessions through one
// Dispatch and read back from the Journal in call order. The fixture IS the step's end-to-end
// integration test, replayed in verification mode in CI — checked in, small, deterministic,
// never hand-edited. Run: `bun scripts/gen-loop-fixture.ts` from packages/agent.

const OUT = join(import.meta.dir, "..", "test", "fixtures", "loop.json");

const d = new Dispatch(openDb(":memory:"));
recordFullLoop(d);
const entries = d.journal.all();
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordGatedSession } from "../test/helpers";

// Regenerate the gated-walkthrough fixture (v0.2 step 2): drive a full gate-step session through
// a fresh Dispatch — mount a gated Scene, hit the gate Refusal with no attempt, attempt the gate
// Item, cross the gate — then read the journal back as readable JSON. The fixture exercises gate
// enforcement in verification replay (a feature isn't done until a recorded session replays it).
// Run: `bun run scripts/gen-gated-fixture.ts` from packages/daemon. CI diffs it; never hand-edit.

const SESSION = "gate-fix";
const OUT = join(import.meta.dir, "..", "test", "fixtures", `${SESSION}.json`);

const d = new Dispatch(openDb(":memory:"));
recordGatedSession(d, SESSION);
const entries = d.journal.read(SESSION);
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordCodeSession } from "../test/helpers";

// Regenerate the run_code + execution-grading fixture (v0.2 step 3): drive a full code session
// through a fresh Dispatch — run code via run_code, grade a predict-output attempt by execution —
// then read the journal back as readable JSON. The fixture exercises run_code + execution-checked
// grading in verification replay (a feature isn't done until a recorded session replays it).
// Run: `bun run scripts/gen-code-fixture.ts` from packages/daemon. CI diffs it; never hand-edit.

const SESSION = "code-fix";
const OUT = join(import.meta.dir, "..", "test", "fixtures", `${SESSION}.json`);

const d = new Dispatch(openDb(":memory:"));
recordCodeSession(d, SESSION);
d.disposeSandbox();
const entries = d.journal.read(SESSION);
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

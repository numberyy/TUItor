import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordLessonSession } from "../test/helpers";

// Regenerate the recorded-session fixture: drive the sample lesson through a fresh Dispatch, read the
// journal back, and write it as readable JSON. Checked in, small, deterministic (ADR-0010). Run:
// `bun scripts/gen-fixture.ts` from packages/daemon. Never hand-edited.

const SESSION = "lesson-fix";
const OUT = join(import.meta.dir, "..", "test", "fixtures", `${SESSION}.json`);

const d = new Dispatch(openDb(":memory:"));
recordLessonSession(d, SESSION);
const entries = d.journal.read(SESSION);
d.disposeSandbox();
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

// Hand whitespace to biome so the checked-in fixture is byte-identical on every regenerate.
await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

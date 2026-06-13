import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordJudgeSession } from "../test/helpers";

// Regenerate the daemon-judge recorded-session fixture (v0.2 step 5): drive an explain-back session
// judged online through a fresh Dispatch (two judged Items enqueued via review, then drained by the
// judge — one confident grade, one below-floor defer + learner self-grade), read the journal back,
// write it as readable JSON. The fixture is the integration test for the judge drain — replayed in
// verification mode in CI, checked in, deterministic. Run from packages/daemon:
//   bun run scripts/gen-judge-fixture.ts

const SESSION = "judge-fix";
const OUT = join(import.meta.dir, "..", "test", "fixtures", `${SESSION}.json`);

const d = new Dispatch(openDb(":memory:"));
recordJudgeSession(d, SESSION);
const entries = d.journal.read(SESSION);
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

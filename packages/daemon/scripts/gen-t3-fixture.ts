import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordGenerateT3Session } from "../test/helpers";

// Regenerate the v0.3 T3 generate-flow recorded fixture (v0.3 prereqs §3/§4/§6; exit criteria 2/3):
// generate(quarantined) → mount in a CLEAN session OK → the same fresh component in a TAINTED session is
// Refused → review-to-unlock approves it → it mounts. Read the journal back and write it as readable
// JSON. The fixture is the end-to-end T3 generate integration test, replayed in verification mode in CI
// (the generate is a deterministic DB write; the approval envelope is in-memory and rebuilt on re-drive,
// so the whole arc replays byte-identically). Checked in, deterministic. Run from packages/daemon:
//   bun run scripts/gen-t3-fixture.ts

const OUT = join(import.meta.dir, "..", "test", "fixtures", "gen-t3-fix.json");

const d = new Dispatch(openDb(":memory:"));
recordGenerateT3Session(d);
const entries = d.journal.all();
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

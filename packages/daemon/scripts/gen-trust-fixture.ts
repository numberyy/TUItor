import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordComponentTrustSession } from "../test/helpers";

// Regenerate the v0.3 rung-aware component-trust recorded fixture (v0.3 prereqs §4/§6; ADR-0019/0020):
// a tainted session is Refused a fresh Generated Component, the renderer's review-to-unlock approves
// it for the session, and the same component then mounts. Read the journal back and write it as
// readable JSON. The fixture is the integration test for the rung-aware mount taint check + the
// approveComponent envelope, replayed in verification mode in CI (the approval is in-memory and
// rebuilt on re-drive, so refused→approved→mounted replays byte-identically). Checked in,
// deterministic. Run from packages/daemon:
//   bun run scripts/gen-trust-fixture.ts

const OUT = join(import.meta.dir, "..", "test", "fixtures", "trust-fix.json");

const d = new Dispatch(openDb(":memory:"));
recordComponentTrustSession(d);
const entries = d.journal.all();
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

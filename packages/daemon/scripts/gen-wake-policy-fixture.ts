import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordWakePolicySession } from "../test/helpers";

// Regenerate the wake-policy recorded-session fixture (v0.2 step 4): drive a set_wake_policy
// session through a fresh Dispatch, read the journal back, write it as readable JSON. The fixture
// is the integration test for per-session wake overrides — replayed in verification mode in CI,
// checked in, deterministic. Run: `bun run scripts/gen-wake-policy-fixture.ts` from packages/daemon.

const SESSION = "wake-fix";
const OUT = join(import.meta.dir, "..", "test", "fixtures", `${SESSION}.json`);

const d = new Dispatch(openDb(":memory:"));
recordWakePolicySession(d, SESSION);
const entries = d.journal.read(SESSION);
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

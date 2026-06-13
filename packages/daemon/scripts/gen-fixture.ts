import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordSampleSession } from "../test/helpers";

// Regenerate the recorded-session fixture: drive the sample session through a fresh
// Dispatch, read the journal back, and write it as readable JSON. The fixture is the v0.1
// integration suite (ADR-0010) — checked in, small, deterministic. Run: `bun run
// scripts/gen-fixture.ts` from packages/daemon. CI never hand-edits it; it diffs it.

const SESSION = "fix-sess";
const OUT = join(import.meta.dir, "..", "test", "fixtures", `${SESSION}.json`);

const d = new Dispatch(openDb(":memory:"));
recordSampleSession(d, SESSION);
const entries = d.journal.read(SESSION);
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

// Hand whitespace to biome so the checked-in fixture is byte-identical on every regenerate
// (the same convention as the agent fixtures): the replay test asserts envelope equality, not
// file whitespace, but CI diffs the file, so it must be deterministic. Without this, the
// regenerate-twice byte-compare drifts on biome's formatting alone.
await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

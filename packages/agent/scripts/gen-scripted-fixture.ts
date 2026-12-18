import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "@tuitor/daemon";
import { recordScriptedSession, SESSION } from "../test/helpers";

// Regenerate the scripted-agent integration fixture (ADR-0010): drive the scripted lesson start
// (test/helpers.ts SCRIPT) through one Dispatch in a fixed order, read the Journal back, and write it
// as readable JSON. The fixture IS the integration suite replayed in verification mode in CI —
// checked in, small, deterministic, never hand-edited. Run: `bun scripts/gen-scripted-fixture.ts`
// from packages/agent.

const OUT = join(import.meta.dir, "..", "test", "fixtures", `${SESSION}.json`);

const d = new Dispatch(openDb(":memory:"));
recordScriptedSession(d);
const entries = d.journal.read(SESSION);
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

// Hand the formatting to biome so the checked-in fixture stays lint-clean (biome owns JSON
// whitespace; the replay test asserts envelope byte-equality, not the file's whitespace).
await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "@tuitor/daemon";
import { recordScriptedSession, SCRIPT, SESSION } from "../test/helpers";

// Regenerate the scripted-agent integration fixture (ADR-0010): drive the full teaching arc
// (teach -> propose -> attempt -> ratify -> schedule, plus reveal-Refusal-then-hint and a
// judged GradeReport) through one Dispatch in a fixed order, read the Journal back, and write
// it as readable JSON. The fixture IS the integration suite replayed in verification mode in
// CI — checked in, small, deterministic, never hand-edited. The script that produced it is
// written alongside so a reviewer can see exactly what the agent did.
// Run: `bun scripts/gen-scripted-fixture.ts` from packages/agent.

const OUT = join(import.meta.dir, "..", "test", "fixtures", `${SESSION}.json`);
const SCRIPT_OUT = join(import.meta.dir, "..", "test", "fixtures", "script.json");

const d = new Dispatch(openDb(":memory:"));
recordScriptedSession(d);
const entries = d.journal.read(SESSION);
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);
// The script the agent process loads in the real-process integration test, written as the
// same readable fixture data the helper exports.
writeFileSync(SCRIPT_OUT, `${JSON.stringify(SCRIPT, null, 2)}\n`);

// Hand the formatting to biome so the checked-in fixtures stay lint-clean (biome owns JSON
// whitespace; the replay test asserts envelope byte-equality, not the file's whitespace).
await Bun.spawn(["bunx", "biome", "check", "--write", OUT, SCRIPT_OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);
console.log(`wrote ${SCRIPT.length} script steps to ${SCRIPT_OUT}`);

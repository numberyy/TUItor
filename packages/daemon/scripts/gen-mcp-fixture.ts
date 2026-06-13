import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { recordMcpSession } from "../test/helpers";

// Regenerate the learner-model MCP recorded-session fixture (v0.2 step 6): drive a renderer lesson
// that schedules a due Item, then an `mcp`-caller review session that reads the due queue + profile
// and records a review outcome through the ordinary record route. Read the FULL journal back (the
// flow spans two sessions — lesson + review — so journal.all() in id order), write it as readable
// JSON. The fixture is the integration test for the MCP surface, replayed in verification mode in
// CI, checked in, deterministic. Run from packages/daemon:
//   bun run scripts/gen-mcp-fixture.ts

const OUT = join(import.meta.dir, "..", "test", "fixtures", "mcp-fix.json");

const d = new Dispatch(openDb(":memory:"));
recordMcpSession(d);
const entries = d.journal.all();
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);

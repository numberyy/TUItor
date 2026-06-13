import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, type JournalEntry, openDb, verify } from "../src/index";
import { recordMcpSession } from "./helpers";

// Verification replay of the learner-model MCP session (v0.2 step 6). The checked-in fixture (an
// MCP client session recorded end-to-end: a renderer lesson + an `mcp`-caller review) re-drives
// byte-identically through a fresh Dispatch over a clean DB. This is the MCP surface's CI
// regression — the `mcp` caller crosses the same Dispatch front door, journaled and replayable like
// any client.

const FIXTURE = join(import.meta.dir, "fixtures", "mcp-fix.json");
function loadFixture(): JournalEntry[] {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as JournalEntry[];
}

describe("MCP session — verification replay", () => {
  test("the checked-in MCP fixture replays byte-identically", () => {
    expect(verify(loadFixture()).ok).toBe(true);
  });

  test("a freshly recorded MCP session replays byte-identically", () => {
    const d = new Dispatch(openDb(":memory:"));
    recordMcpSession(d);
    expect(verify(d.journal.all()).ok).toBe(true);
  });

  test("the checked-in fixture matches a fresh recording (no silent drift)", () => {
    const d = new Dispatch(openDb(":memory:"));
    recordMcpSession(d);
    const fresh = d.journal.all();
    const fixture = loadFixture();
    expect(fresh.length).toBe(fixture.length);
    // Compare the request stream (the recorded effects), JSON-canonicalized — the fixture is
    // regenerable from recordMcpSession, so a drift here means the script and the fixture diverged.
    const reqs = (es: JournalEntry[]) => es.map((e) => JSON.stringify(e.request));
    expect(reqs(fresh)).toEqual(reqs(fixture));
  });

  test("tampering an mcp record_outcome response is caught by verify", () => {
    const entries = loadFixture();
    const idx = entries.findIndex(
      (e) => e.request.method === "record" && e.request.caller === "mcp",
    );
    expect(idx).toBeGreaterThanOrEqual(0);
    const tampered = entries.map((e, i) =>
      i === idx
        ? {
            ...e,
            response: {
              ...e.response,
              result: { outcome: "ok" as const, value: { tampered: true } },
            },
          }
        : e,
    );
    expect(verify(tampered as JournalEntry[]).ok).toBe(false);
  });
});

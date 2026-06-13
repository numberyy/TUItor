import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, type JournalEntry, openDb, verify } from "../src/index";
import { recordCanvasSession } from "./helpers";

// Verification replay of the live native-session loop (live-session loop design §1, §2). The
// checked-in fixture — a session that mounts, patches, steps across a gate, and unmounts, with the
// agent started — re-drives byte-identically through a fresh Dispatch over a clean DB. The canvas
// PUSHES are delivery of these journaled calls (never their own journal rows), so re-driving the
// calls reproduces the canvas state with no replay divergence. startAgent's response is skipped in
// verify (the spawned child is a non-replayable side effect, like the judge/mcp children).

const FIXTURE = join(import.meta.dir, "fixtures", "canvas-fix.json");
function loadFixture(): JournalEntry[] {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as JournalEntry[];
}

describe("Live session loop — verification replay", () => {
  test("the checked-in canvas fixture replays byte-identically", () => {
    expect(verify(loadFixture()).ok).toBe(true);
  });

  test("a freshly recorded canvas session replays byte-identically", () => {
    const d = new Dispatch(openDb(":memory:"));
    recordCanvasSession(d);
    expect(verify(d.journal.all()).ok).toBe(true);
  });

  test("the checked-in fixture matches a fresh recording (no silent drift)", () => {
    const d = new Dispatch(openDb(":memory:"));
    recordCanvasSession(d);
    const fresh = d.journal.all();
    const fixture = loadFixture();
    expect(fresh.length).toBe(fixture.length);
    const reqs = (es: JournalEntry[]) => es.map((e) => JSON.stringify(e.request));
    expect(reqs(fresh)).toEqual(reqs(fixture));
  });

  test("the fixture exercises every canvas-mutating route (mount/patch/advanceStep/unmount)", () => {
    const methods = new Set(loadFixture().map((e) => e.request.method));
    for (const m of ["mount", "patch", "advanceStep", "unmount", "startAgent"]) {
      expect(methods.has(m)).toBe(true);
    }
  });

  test("tampering a mount response is caught by verify", () => {
    const entries = loadFixture();
    const idx = entries.findIndex((e) => e.request.method === "mount");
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

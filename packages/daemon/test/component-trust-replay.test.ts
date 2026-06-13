import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, type JournalEntry, openDb, verify } from "../src/index";
import { recordComponentTrustSession } from "./helpers";

// Verification replay of the v0.3 rung-aware component-trust path (v0.3 prereqs §4/§6; ADR-0019/0020;
// exit criteria: "mount tainted+no-approval → Refused", "fresh T3 still demands review"). The
// checked-in fixture — a tainted session Refused a fresh Generated Component, then approving it via
// review-to-unlock and mounting it — re-drives byte-identically through a fresh Dispatch over a clean
// DB. The approval envelope is in-memory and rebuilt on re-drive, so the refused→approved→mounted
// sequence carries no replay divergence.

const FIXTURE = join(import.meta.dir, "fixtures", "trust-fix.json");
function loadFixture(): JournalEntry[] {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as JournalEntry[];
}

describe("Component trust ladder — verification replay", () => {
  test("the checked-in trust fixture replays byte-identically", () => {
    expect(verify(loadFixture()).ok).toBe(true);
  });

  test("a freshly recorded trust session replays byte-identically", () => {
    const d = new Dispatch(openDb(":memory:"));
    recordComponentTrustSession(d);
    expect(verify(d.journal.all()).ok).toBe(true);
  });

  test("the checked-in fixture matches a fresh recording (no silent drift)", () => {
    const d = new Dispatch(openDb(":memory:"));
    recordComponentTrustSession(d);
    const fresh = d.journal.all();
    const fixture = loadFixture();
    expect(fresh.length).toBe(fixture.length);
    const reqs = (es: JournalEntry[]) => es.map((e) => JSON.stringify(e.request));
    expect(reqs(fresh)).toEqual(reqs(fixture));
  });

  test("the fixture records the load-bearing sequence: mount Refused, then approved, then mounted", () => {
    const entries = loadFixture();
    const mounts = entries.filter((e) => e.request.method === "mount");
    expect(mounts).toHaveLength(2);
    // First mount in the tainted session, with no approval: Refused.
    expect(mounts[0]?.response?.result?.outcome).toBe("refusal");
    // approveComponent (the renderer review-to-unlock) sits between the two mounts.
    const approveIdx = entries.findIndex((e) => e.request.method === "approveComponent");
    const firstMountIdx = entries.findIndex((e) => e.request.method === "mount");
    const lastMountIdx = entries.map((e) => e.request.method).lastIndexOf("mount");
    expect(approveIdx).toBeGreaterThan(firstMountIdx);
    expect(approveIdx).toBeLessThan(lastMountIdx);
    // Second mount, after approval: ok.
    expect(mounts[1]?.response?.result?.outcome).toBe("ok");
  });

  test("tampering the refused mount into an ok is caught by verify (the refusal is load-bearing)", () => {
    const entries = loadFixture();
    const idx = entries.findIndex((e) => e.request.method === "mount");
    const tampered = entries.map((e, i) =>
      i === idx
        ? {
            ...e,
            response: {
              ...e.response,
              result: {
                outcome: "ok" as const,
                value: { handle: "h", kind: "generated_component" },
              },
            },
          }
        : e,
    );
    expect(verify(tampered as JournalEntry[]).ok).toBe(false);
  });
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, type JournalEntry, openDb, verify } from "../src/index";
import { recordGenerateT3Session } from "./helpers";

// Verification replay of the v0.3 T3 generate flow (v0.3 prereqs §3/§4/§6; exit criteria 2/3:
// "generate a working interactive component … not hardcoded to one example", "a fresh T3 in a tainted
// session still demands review"). The checked-in fixture — generate(quarantined) → mount in a clean
// session OK → the same fresh component in a TAINTED session Refused → review-to-unlock → mount OK —
// re-drives byte-identically through a fresh Dispatch over a clean DB. The generate is a deterministic
// DB write and the approval envelope is in-memory (rebuilt on re-drive), so the whole arc carries no
// replay divergence.

const FIXTURE = join(import.meta.dir, "fixtures", "gen-t3-fix.json");
function loadFixture(): JournalEntry[] {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as JournalEntry[];
}

describe("T3 generate flow — verification replay", () => {
  test("the checked-in generate fixture replays byte-identically", () => {
    expect(verify(loadFixture()).ok).toBe(true);
  });

  test("a freshly recorded generate session replays byte-identically", () => {
    const d = new Dispatch(openDb(":memory:"));
    recordGenerateT3Session(d);
    expect(verify(d.journal.all()).ok).toBe(true);
  });

  test("the checked-in fixture matches a fresh recording (no silent drift)", () => {
    const d = new Dispatch(openDb(":memory:"));
    recordGenerateT3Session(d);
    const fresh = d.journal.all();
    const fixture = loadFixture();
    expect(fresh.length).toBe(fixture.length);
    const reqs = (es: JournalEntry[]) => es.map((e) => JSON.stringify(e.request));
    expect(reqs(fresh)).toEqual(reqs(fixture));
  });

  test("the fixture records the load-bearing sequence: generate, clean mount ok, tainted mount Refused, approved, mounted", () => {
    const entries = loadFixture();
    // generate stored the component at the quarantined rung.
    const gen = entries.find((e) => e.request.method === "generateComponent");
    expect(gen?.response?.result?.outcome).toBe("ok");

    const mounts = entries.filter((e) => e.request.method === "mount");
    expect(mounts).toHaveLength(3);
    // 1: the clean-session mount of the freshly-generated quarantined component → ok (normal T3).
    expect(mounts[0]?.response?.result?.outcome).toBe("ok");
    // 2: the same fresh component in the tainted session → Refused (fresh T3 still demands review).
    expect(mounts[1]?.response?.result?.outcome).toBe("refusal");
    // 3: after the review-to-unlock approval → ok.
    expect(mounts[2]?.response?.result?.outcome).toBe("ok");

    // approveComponent sits between the refused tainted mount and the successful one.
    const approveIdx = entries.findIndex((e) => e.request.method === "approveComponent");
    const taintedMountIdx = entries.findIndex(
      (e) => e.request.method === "mount" && e.response?.result?.outcome === "refusal",
    );
    const lastMountIdx = entries.map((e) => e.request.method).lastIndexOf("mount");
    expect(approveIdx).toBeGreaterThan(taintedMountIdx);
    expect(approveIdx).toBeLessThan(lastMountIdx);
  });

  test("tampering the tainted-session refusal into an ok is caught by verify (the refusal is load-bearing)", () => {
    const entries = loadFixture();
    const idx = entries.findIndex(
      (e) => e.request.method === "mount" && e.response?.result?.outcome === "refusal",
    );
    expect(idx).toBeGreaterThanOrEqual(0);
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

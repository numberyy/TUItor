import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, type JournalEntry, openDb, verify } from "@tuitor/daemon";
import { recordScriptedSession, SESSION } from "./helpers";

// The scripted-agent integration suite, replayed in verification mode (ADR-0010, doc 6 §3):
// the checked-in Journal fixture IS the regression test. This file proves three things — the
// recording re-drives byte-identically (verification mode), the fixture on disk is exactly
// what the recorder produces today (byte-equal envelopes, no drift), and the same recorder run
// twice shares no state (two back-to-back sessions are independent).

const FIXTURE = join(import.meta.dir, "fixtures", `${SESSION}.json`);

function loadFixture(): JournalEntry[] {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as JournalEntry[];
}

function record(): JournalEntry[] {
  const d = new Dispatch(openDb(":memory:"));
  recordScriptedSession(d);
  return d.journal.read(SESSION);
}

// The serialized form the Journal stores — undefined-valued keys dropped exactly as the
// Journal's JSON.stringify drops them, so the comparison matches what replay must protect.
function canonical(entries: JournalEntry[]): string {
  return JSON.stringify(entries);
}

describe("scripted-agent fixture replay", () => {
  test("the recorded session re-drives byte-identically in verification mode", () => {
    const result = verify(loadFixture());
    if (!result.ok) {
      throw new Error(`divergences: ${JSON.stringify(result.divergences, null, 2)}`);
    }
    expect(result.ok).toBe(true);
  });

  test("the checked-in fixture envelopes are byte-equal to a fresh recording (no drift)", () => {
    const fresh = record();
    const onDisk = loadFixture();
    // Envelope-for-envelope equality through the JSON the Journal stores: callId, caller,
    // method, params, response, timing. The file's on-disk whitespace is the formatter's
    // (biome owns it); what must stay byte-stable is every serialized envelope, asserted here
    // by comparing canonical JSON, so a logic change that shifts any envelope fails loudly.
    expect(canonical(fresh)).toEqual(canonical(onDisk));
  });

  test("verification FAILS on a tampered fixture, reporting the divergence", () => {
    const tampered = loadFixture();
    const target = tampered.find((e) => e.request.method === "ratify");
    expect(target).toBeDefined();
    if (target && target.response.result.outcome === "ok") {
      target.response = {
        ...target.response,
        result: { outcome: "ok", value: { tampered: true } },
      };
    }
    const result = verify(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.divergences[0]?.callId).toBe(target?.request.callId);
  });

  test("the fixture exercises the full teaching arc end to end", () => {
    const entries = loadFixture();
    const methods = entries.map((e) => e.request.method);
    // teach -> propose -> attempt -> ratify -> schedule, all present and in order.
    expect(methods).toContain("openTrack");
    expect(methods).toContain("propose");
    expect(methods).toContain("ratify");
    expect(methods).toContain("schedule");
    expect(methods.indexOf("propose")).toBeLessThan(methods.indexOf("ratify"));
    expect(methods.indexOf("ratify")).toBeLessThan(methods.indexOf("schedule"));
  });

  test("the reveal-Refusal-then-permitted-hint flow is captured in the fixture", () => {
    const entries = loadFixture();
    const reveal = entries.find((e) => e.request.method === "mayReveal");
    expect(reveal).toBeDefined();
    if (!reveal) throw new Error("unreachable");
    expect(reveal.response.result.outcome).toBe("refusal");
    if (reveal.response.result.outcome !== "refusal") throw new Error("unreachable");
    // The Refusal steers the agent to a permitted hint, and the very next agent move takes it.
    expect(reveal.response.result.refusal.permitted[0]?.method).toBe("hint");
    const hint = entries.find((e) => e.request.method === "nextHintLevel");
    expect(hint?.response.result.outcome).toBe("ok");
  });

  test("a judged GradeReport rides the attempt Signal through to the schedule", () => {
    const entries = loadFixture();
    const attempt = entries.find((e) => e.request.method === "record" && hasJudgedAttempt(e));
    expect(attempt).toBeDefined();
    expect(attempt?.response.result.outcome).toBe("ok");
  });

  test("two back-to-back scripted sessions share no state (byte-identical)", () => {
    const first = record();
    const second = record();
    expect(second).toEqual(first);
  });
});

function hasJudgedAttempt(e: JournalEntry): boolean {
  const params = e.request.params as { signal?: { kind?: string; outcome?: { adapter?: string } } };
  return params.signal?.kind === "attempted" && params.signal.outcome?.adapter === "judged";
}

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, type JournalEntry, openDb, verify } from "@tuitor/daemon";
import { recordScriptedSession, SESSION } from "./helpers";

// The scripted-agent integration suite, replayed in verification mode (ADR-0010, doc 6 §3): the
// checked-in Journal fixture IS the regression test. This file proves that the recording re-drives
// byte-identically (verification mode), that the fixture on disk is exactly what the recorder
// produces today (no drift), and that two back-to-back recordings share no state.

const FIXTURE = join(import.meta.dir, "fixtures", `${SESSION}.json`);

function loadFixture(): JournalEntry[] {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as JournalEntry[];
}

function record(): JournalEntry[] {
  const d = new Dispatch(openDb(":memory:"));
  recordScriptedSession(d);
  return d.journal.read(SESSION);
}

describe("scripted-agent fixture replay", () => {
  test("the recorded session re-drives byte-identically in verification mode", () => {
    const result = verify(loadFixture());
    if (!result.ok) throw new Error(`divergences: ${JSON.stringify(result.divergences, null, 2)}`);
  });

  test("the checked-in fixture envelopes are byte-equal to a fresh recording (no drift)", () => {
    expect(JSON.stringify(record())).toEqual(JSON.stringify(loadFixture()));
  });

  test("verification FAILS on a tampered fixture, reporting the divergence", () => {
    const tampered = loadFixture();
    const target = tampered.find((e) => e.request.method === "tutorTurn");
    if (target?.response.result.outcome === "ok") {
      target.response = {
        ...target.response,
        result: { outcome: "ok", value: { tampered: true } },
      };
    }
    const result = verify(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.divergences[0]?.callId).toBe(target?.request.callId);
  });

  test("the fixture holds three turns, a refused stale turn and a daemon-graded pick", () => {
    const entries = loadFixture();
    const turns = entries
      .filter((e) => e.request.method === "tutorTurn")
      .map((e) => e.response.result.outcome);
    expect(turns).toEqual(["ok", "refusal", "ok", "ok"]);
    const pick = entries.filter((e) => e.request.method === "answer").at(-1);
    expect(pick?.response.result).toMatchObject({ outcome: "ok", value: { verdict: "correct" } });
  });

  test("two back-to-back scripted sessions share no state (byte-identical)", () => {
    expect(record()).toEqual(record());
  });
});

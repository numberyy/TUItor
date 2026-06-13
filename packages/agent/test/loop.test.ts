import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, type JournalEntry, openDb, verify } from "@tuitor/daemon";
import type { ExitTicket, ResumePlan, ReviewStep } from "@tuitor/schemas";
import { LOOP_ITEM, LOOP_RESUME_SESSION, LOOP_SESSION, recordFullLoop } from "./helpers";

// The full user-facing loop end to end (build-order step 10): learn → teach → exit ticket →
// resume, recorded across two Sessions and replayed in verification mode. This is the step's
// integration deliverable — the checked-in fixture IS the regression test, re-driven byte-
// identically through a fresh Dispatch with zero API calls. It proves the loop closes: a sitting
// is learned, the exit ticket fires at close, and resuming the (closed) Track is cold and opens a
// recap quiz that re-mounts the just-scheduled Item offline.

const FIXTURE = join(import.meta.dir, "fixtures", "loop.json");

function loadFixture(): JournalEntry[] {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as JournalEntry[];
}

function record(): JournalEntry[] {
  const d = new Dispatch(openDb(":memory:"));
  recordFullLoop(d);
  return d.journal.all();
}

function pickValue<T>(entries: JournalEntry[], method: string): T {
  const e = entries.find((x) => x.request.method === method);
  if (e?.response.result.outcome !== "ok") throw new Error(`no ok ${method} in fixture`);
  return e.response.result.value as T;
}

describe("full loop fixture", () => {
  test("the recorded loop re-drives byte-identically in verification mode", () => {
    const result = verify(loadFixture());
    if (!result.ok) throw new Error(`divergences: ${JSON.stringify(result.divergences, null, 2)}`);
    expect(result.ok).toBe(true);
  });

  test("the checked-in fixture is byte-equal to a fresh recording (no drift)", () => {
    expect(JSON.stringify(record())).toEqual(JSON.stringify(loadFixture()));
  });

  test("two back-to-back recordings share no state (byte-identical)", () => {
    expect(record()).toEqual(record());
  });

  test("learn opens the sitting, teach proposes/schedules, in order", () => {
    const methods = loadFixture().map((e) => e.request.method);
    expect(methods).toContain("learnTrack");
    expect(methods).toContain("propose");
    expect(methods).toContain("schedule");
    expect(methods.indexOf("learnTrack")).toBeLessThan(methods.indexOf("propose"));
    expect(methods.indexOf("propose")).toBeLessThan(methods.indexOf("schedule"));
  });

  test("the exit ticket fires at lesson close, carrying the ratified Item", () => {
    const ticket = pickValue<ExitTicket>(loadFixture(), "closeSessionWithTicket");
    expect(ticket.source).toBe("ratified");
    expect(ticket.items).toEqual([LOOP_ITEM]);
    expect(ticket.session).toBe(LOOP_SESSION);
  });

  test("resume after a closed Session is cold and seeds a recap from the scheduled Item", () => {
    const plan = pickValue<ResumePlan>(loadFixture(), "resumeTrack");
    expect(plan.mode).toBe("cold");
    if (plan.mode !== "cold") throw new Error("unreachable");
    expect(plan.reason).toBe("session_closed");
    expect(plan.session).toBe(LOOP_RESUME_SESSION);
    expect(plan.recapItems).toEqual([LOOP_ITEM]);
  });

  test("the recap quiz re-mounts the Item offline (no model in the loop)", () => {
    const step = pickValue<ReviewStep>(loadFixture(), "reviewNext");
    expect(step.done).toBe(false);
    if (step.done) throw new Error("unreachable");
    expect(step.item).toBe(LOOP_ITEM);
    expect(step.artifactRef).toEqual({ artifact: "prefab", name: "quiz", props: {} });
  });

  test("the recap and exit-ticket Sessions are distinct (resume re-enters the Track, not the chat)", () => {
    const sessions = new Set(loadFixture().map((e) => e.request.context.session));
    expect(sessions.has(LOOP_SESSION)).toBe(true);
    expect(sessions.has(LOOP_RESUME_SESSION)).toBe(true);
  });
});

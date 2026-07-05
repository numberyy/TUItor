import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatchResponse } from "@tuitor/schemas";
import { Dispatch, type JournalEntry, openDb, playback, Registrar, verify } from "../src/index";
import {
  HINTS,
  MCQ,
  REF,
  recordCodeSession,
  recordGatedSession,
  recordJudgeSession,
  recordSampleSession,
  recordWakePolicySession,
  req,
} from "./helpers";

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

// Open a session worth of records to operate on.
function seeded() {
  const { db, d } = mk();
  const S = "s1";
  const ctx = (m: string, p: unknown, t: number, id: string) => d.handle(req(m, p, t, id, S));
  ctx("openTrack", { id: "t", topic: "Rust", session: S }, 1000, "0");
  ctx("openSession", { id: S, track: "t" }, 1001, "1");
  ctx(
    "upsertConcept",
    { id: "c", label: "Borrow", track: "t", prereqs: [], session: S },
    1002,
    "2",
  );
  ctx("openActivity", { id: "a", session: S, kind: "quiz" }, 1003, "3");
  ctx(
    "propose",
    {
      proposal: {
        id: "i",
        graderType: "deterministic",
        prompt: "Which?",
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["c"],
        activityId: "a",
      },
      session: S,
    },
    1004,
    "4",
  );
  return { db, d, S };
}

function expectRefusal(
  r: DispatchResponse,
): Extract<DispatchResponse["result"], { outcome: "refusal" }> {
  expect(r.result.outcome).toBe("refusal");
  if (r.result.outcome !== "refusal") throw new Error("unreachable");
  return r.result;
}

describe("Dispatch envelope validation", () => {
  test("a malformed envelope is Refused, not thrown", () => {
    const { d } = mk();
    const r = d.handle({ not: "a request" });
    const ref = expectRefusal(r);
    expect(ref.refusal.refused).toBe("malformed envelope");
  });

  test("a wrong protocol version fails parse and is Refused", () => {
    const { d } = mk();
    const r = d.handle({
      protocolVersion: 999,
      callId: "x",
      caller: "agent",
      method: "mastery",
      params: { concept: "c" },
      context: { nowMs: 1 },
    });
    expect(expectRefusal(r).refusal.refused).toBe("malformed envelope");
  });

  test("an unknown callerIdentity is Refused", () => {
    const { d } = mk();
    // `caller` is enum-constrained, so an unknown caller fails envelope parse first.
    const bad = d.handle({
      protocolVersion: 1,
      callId: "x",
      caller: "intruder",
      method: "mastery",
      params: { concept: "c" },
      context: { nowMs: 1 },
    });
    expect(expectRefusal(bad).refusal.refused).toBe("malformed envelope");
  });

  test("an unknown method is Refused with the known list as the alternative", () => {
    const { d } = mk();
    const r = d.handle(req("teleport", {}, 1, "x", "s"));
    const ref = expectRefusal(r);
    expect(ref.refusal.refused).toBe("teleport");
    expect(ref.refusal.permitted[0]?.description).toContain("record");
  });

  test("malformed params at a known method Refuse cleanly, never crash", () => {
    const { d } = mk();
    const r = d.handle(req("mastery", { concept: 42 }, 1, "x", "s"));
    expect(expectRefusal(r).refusal.refused).toBe("mastery");
  });

  // Refusal ergonomics (live-dogfood): a malformed `propose` used to open with a raw Zod dump — paths,
  // no move. The reason must now LEAD with a one-line human steer naming the wrapper shape and the
  // usual cause (fields beside `proposal` instead of inside it; body/hints not matching the
  // graderType), then carry the Zod issues. Mutation checks: the steer precedes the machine detail,
  // and the flat-params methods (mastery above) stay unprefixed so their Zod paths are not buried.
  test("a malformed propose leads with the human steer, then the Zod issues", () => {
    const { d, S } = seeded();
    // The classic malformation: proposal fields placed BESIDE `proposal` instead of inside it.
    const r = d.handle(req("propose", { id: "x", prompt: "p", session: S }, 9, "p", S));
    const ref = expectRefusal(r);
    expect(ref.refusal.refused).toBe("propose");
    expect(ref.refusal.reason).toContain("placed beside `proposal` instead of inside it");
    expect(ref.refusal.reason).toContain("malformed params:");
    // The steer comes FIRST; the machine dump follows it.
    expect(ref.refusal.reason.indexOf("propose takes {proposal:")).toBeLessThan(
      ref.refusal.reason.indexOf("malformed params:"),
    );
  });

  test("flat-params methods keep the bare Zod reason (no propose steer bleeding across routes)", () => {
    const { d } = mk();
    const r = d.handle(req("mastery", { concept: 42 }, 1, "x", "s"));
    const ref = expectRefusal(r);
    expect(ref.refusal.reason.startsWith("malformed params:")).toBe(true);
  });

  test("a handler that throws on bad inner content is converted to a Refusal", () => {
    const { d, S } = seeded();
    // A proposal whose body fails ItemBody validation refuses at the params seam.
    const r = d.handle(
      req(
        "propose",
        {
          proposal: {
            id: "x",
            graderType: "deterministic",
            prompt: "p",
            body: { format: "mcq", options: ["only-one"], answerIndex: 0 },
            hints: HINTS,
            artifactRef: REF,
            conceptLinks: ["c"],
            activityId: "a",
          },
          session: S,
        },
        9,
        "p",
        S,
      ),
    );
    expect(r.result.outcome).toBe("refusal");
  });
});

describe("Dispatch routing carries the Registrar's Refusals through unchanged", () => {
  test("reveal before an attempt returns the Registrar's structured Refusal", () => {
    const { d, S } = seeded();
    const r = d.handle(
      req(
        "record",
        { signal: { kind: "revealed", item: "i", learnerInitiated: true }, session: S },
        5,
        "r",
        S,
      ),
    );
    const ref = expectRefusal(r);
    expect(ref.refusal.refused).toBe("reveal");
    expect(ref.refusal.permitted[0]?.method).toBe("hint");
  });

  test("scheduling an unratified item is Refused with ratify as the alternative", () => {
    const { d, S } = seeded();
    const r = d.handle(req("schedule", { item: "i" }, 6, "s", S));
    expect(expectRefusal(r).refusal.permitted[0]?.method).toBe("ratify");
  });

  test("the happy path returns ok with the Registrar's value", () => {
    const { d, S } = seeded();
    const r = d.handle(req("itemState", { item: "i" }, 7, "is", S));
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome === "ok") {
      expect((r.result.value as { id: string }).id).toBe("i");
    }
  });

  test("the direct ratify route carries the full edited Item through (finding)", () => {
    const { d, S } = seeded();
    const stored = d.handle(req("itemState", { item: "i" }, 8, "is2", S));
    if (stored.result.outcome !== "ok") throw new Error("expected stored item");
    const item = stored.result.value as Record<string, unknown>;
    const edited = { ...item, prompt: "A sharper prompt?" };
    const r = d.handle(req("ratify", { item: "i", verdict: "edited", edited }, 9, "rat", S));
    expect(r.result.outcome).toBe("ok");
    const after = d.handle(req("itemState", { item: "i" }, 10, "is3", S));
    if (after.result.outcome !== "ok") throw new Error("expected item");
    expect((after.result.value as { prompt: string; status: string }).prompt).toBe(
      "A sharper prompt?",
    );
    expect((after.result.value as { status: string }).status).toBe("ratified");
  });

  test("the direct ratify route refuses an edited verdict with no edited Item (finding)", () => {
    const { d, S } = seeded();
    const r = d.handle(req("ratify", { item: "i", verdict: "edited" }, 11, "rat2", S));
    expect(expectRefusal(r).refusal.permitted[0]?.method).toBe("ratify");
    const after = d.handle(req("itemState", { item: "i" }, 12, "is4", S));
    if (after.result.outcome !== "ok") throw new Error("expected item");
    // The stale proposal was not silently ratified.
    expect((after.result.value as { status: string }).status).toBe("proposed");
  });
});

describe("Journal round-trip and the whole-message invariant", () => {
  test("every Dispatch round-trip is journaled, full envelopes both directions", () => {
    const { d, S } = seeded();
    const entries = d.journal.read(S);
    expect(entries.length).toBe(5);
    for (const e of entries) {
      expect(e.request.protocolVersion).toBe(1);
      expect(e.response.protocolVersion).toBe(1);
      expect(e.session).toBe(S);
    }
  });

  test("journal timing comes from the injected clock, never wall-clock", () => {
    const { d } = mk();
    d.handle(req("openTrack", { id: "t", topic: "x", session: "s" }, 424242, "c0", "s"));
    expect(d.journal.read("s")[0]?.recordedMs).toBe(424242);
  });

  test("no journal row ever holds a stream chunk — requests carry whole params", () => {
    const { d, S } = seeded();
    for (const e of d.journal.read(S)) {
      // Every recorded request is a complete, re-parseable envelope (not a chunk).
      expect(e.request).toHaveProperty("method");
      expect(e.request).toHaveProperty("params");
      expect(e.request).toHaveProperty("context");
    }
  });

  test("identical requests under the same injected clock produce byte-identical journal rows", () => {
    const a = mk();
    const b = mk();
    recordSampleSession(a.d);
    recordSampleSession(b.d);
    const ra = a.d.journal.read("fix-sess");
    const rb = b.d.journal.read("fix-sess");
    expect(JSON.stringify(ra)).toBe(JSON.stringify(rb));
  });

  test("a no-session read journals under no session and is excluded from a session read", () => {
    const { d, S } = seeded();
    d.handle(req("mastery", { concept: "c" }, 8, "m", undefined)); // no calling session
    expect(d.journal.read(S).some((e) => e.request.method === "mastery")).toBe(false);
  });
});

describe("Rotation: keep the last N sessions full, thin older ones", () => {
  // KEEP_FULL = 20 (journal.ts). Boundary tests at exactly N and N+1.
  function recordN(d: Dispatch, count: number) {
    for (let i = 0; i < count; i++) {
      d.handle(
        req("openTrack", { id: `t${i}`, topic: "x", session: `s${i}` }, i + 1, `c${i}`, `s${i}`),
      );
    }
  }
  // The raw stored response cell, null after thinning — read straight off the held db,
  // bypassing read()'s re-derivation of thinned rows.
  function rawResponse(db: ReturnType<typeof openDb>, session: string): string | null {
    return (
      db
        .query<{ response: string | null }, [string]>(
          "SELECT response FROM journal WHERE session_id = ? ORDER BY id LIMIT 1",
        )
        .get(session)?.response ?? null
    );
  }

  test("at exactly N sessions, rotation thins nothing", () => {
    const { db, d } = mk();
    recordN(d, 20);
    d.journal.rotate();
    for (let i = 0; i < 20; i++) {
      expect(rawResponse(db, `s${i}`)).not.toBeNull();
    }
  });

  test("at N+1 sessions, exactly the oldest is thinned", () => {
    const { db, d } = mk();
    recordN(d, 21);
    d.journal.rotate();
    expect(rawResponse(db, "s0")).toBeNull(); // oldest thinned
    expect(rawResponse(db, "s1")).not.toBeNull(); // the rest kept full
    expect(rawResponse(db, "s20")).not.toBeNull();
  });

  test("a thinned session still reads back a parseable, re-derivable envelope", () => {
    const { d } = mk();
    recordN(d, 21);
    d.journal.rotate();
    const entries = d.journal.read("s0");
    expect(entries.length).toBe(1);
    expect(entries[0]?.response.result.outcome).toBe("ok");
  });

  // A value-bearing call in s0: mayReveal on a non-existent item re-derives to a Refusal
  // (outcome:"refusal"), which does NOT match the thinned placeholder ({outcome:"ok",value:null}).
  // Recording it as the OLDEST session and padding past KEEP_FULL forces it to be thinned, so
  // verify() must skip the diff and accept it on a successful re-drive (finding).
  function recordValueBearingThenPad(d: Dispatch, total: number) {
    // s0: a value-bearing call (a Refusal), re-drivable on a fresh empty DB.
    d.handle(req("mayReveal", { item: "ghost" }, 1, "s0-0", "s0"));
    // pad sessions s1..s(total-1) so s0 falls outside KEEP_FULL.
    for (let i = 1; i < total; i++) {
      d.handle(
        req("openTrack", { id: `t${i}`, topic: "x", session: `s${i}` }, i + 1, `c${i}`, `s${i}`),
      );
    }
  }

  test("verify accepts a thinned value-bearing row (re-drive succeeds, no spurious divergence)", () => {
    const { d } = mk();
    recordValueBearingThenPad(d, 21); // s0..s20 → 21 sessions, s0 thinned
    d.journal.rotate();
    const entries = d.journal.read("s0");
    expect(entries[0]?.thinned).toBe(true); // the value-bearing row was thinned
    // Old verify() deep-equalled the re-derived Refusal against the {ok,null} placeholder and
    // falsely failed; the fixed verify() skips a thinned row's diff.
    expect(verify(entries).ok).toBe(true);
  });

  test("at exactly N (no thinning) the value-bearing row is full and still verifies", () => {
    const { d } = mk();
    recordValueBearingThenPad(d, 20); // exactly KEEP_FULL → nothing thinned
    d.journal.rotate();
    const entries = d.journal.read("s0");
    expect(entries[0]?.thinned).toBeUndefined(); // full row, not thinned
    expect(verify(entries).ok).toBe(true);
  });

  test("a FULL value-bearing row still catches tampering (the skip is thinned-only)", () => {
    const { d } = mk();
    recordValueBearingThenPad(d, 20); // s0 stays full
    d.journal.rotate();
    const entries = d.journal.read("s0");
    // Tamper the recorded (full, non-thinned) response: the fresh re-drive must diverge.
    const target = entries[0];
    if (target && target.response.result.outcome === "refusal") {
      target.response = {
        ...target.response,
        result: {
          outcome: "refusal",
          refusal: { refused: "x", reason: "tampered", permitted: [] },
        },
      };
    }
    expect(verify(entries).ok).toBe(false);
  });
});

describe("Verification replay (the v0.1 integration suite, ADR-0010)", () => {
  const FIXTURE = join(import.meta.dir, "fixtures", "fix-sess.json");
  function loadFixture(): JournalEntry[] {
    return JSON.parse(readFileSync(FIXTURE, "utf8")) as JournalEntry[];
  }

  test("the checked-in fixture session verifies against a fresh Dispatch", () => {
    const result = verify(loadFixture());
    expect(result.ok).toBe(true);
  });

  test("a freshly recorded session re-verifies (replay is byte-stable)", () => {
    const { d } = mk();
    recordSampleSession(d);
    const result = verify(d.journal.read("fix-sess"));
    expect(result.ok).toBe(true);
  });

  test("verification FAILS on a tampered fixture, reporting the divergence", () => {
    const tampered = loadFixture();
    // Tamper a copy: flip a recorded response value so the fresh run must diverge.
    const target = tampered.find((e) => e.request.method === "mastery");
    expect(target).toBeDefined();
    if (target && target.response.result.outcome === "ok") {
      target.response = {
        ...target.response,
        result: { outcome: "ok", value: { tampered: true } },
      };
    }
    const result = verify(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.divergences[0]?.callId).toBe(target?.request.callId);
    }
  });

  // The v0.2 gated-walkthrough fixture: a full gate-step session (mount → onto gate → Refused
  // past gate → attempt → cross). Replay re-drives gate enforcement end-to-end (a feature isn't
  // done until a recorded session exercises it in verification replay).
  const GATE_FIXTURE = join(import.meta.dir, "fixtures", "gate-fix.json");
  function loadGated(): JournalEntry[] {
    return JSON.parse(readFileSync(GATE_FIXTURE, "utf8")) as JournalEntry[];
  }

  test("the checked-in gated fixture verifies against a fresh Dispatch", () => {
    expect(verify(loadGated()).ok).toBe(true);
  });

  test("a freshly recorded gated session re-verifies (gate enforcement is replay-stable)", () => {
    const { d } = mk();
    recordGatedSession(d);
    expect(verify(d.journal.read("gate-fix")).ok).toBe(true);
  });

  test("the recording captures the gate Refusal (advancing past an unattempted gate)", () => {
    const entries = loadGated();
    const refusals = entries.filter(
      (e) => e.request.method === "advanceStep" && e.response.result.outcome === "refusal",
    );
    expect(refusals.length).toBe(1);
    const r = refusals[0]?.response.result;
    if (r?.outcome === "refusal") {
      expect(r.refusal.refused).toBe("advanceGate");
      expect(r.refusal.reason).toContain("gate-i1");
    }
  });

  test("tampering the gated recording's final crossed step is caught by verify", () => {
    const tampered = loadGated();
    // The last advanceStep is the post-attempt crossing (ok, step 2). Flip its recorded step so
    // a faithful re-drive diverges.
    const target = [...tampered]
      .reverse()
      .find((e) => e.request.method === "advanceStep" && e.response.result.outcome === "ok");
    if (target && target.response.result.outcome === "ok") {
      target.response = {
        ...target.response,
        result: { outcome: "ok", value: { ...(target.response.result.value as object), step: 99 } },
      };
    }
    expect(verify(tampered).ok).toBe(false);
  });

  // The v0.2 run_code + execution-grading fixture: a code session that runs code via run_code and
  // grades predict-output attempts by execution. Replay re-drives the sandbox; the runs are
  // deterministic under the injected seed, so the re-run is byte-identical (ADR-0010). A feature
  // isn't done until a recorded session exercises it in verification replay.
  const CODE_FIXTURE = join(import.meta.dir, "fixtures", "code-fix.json");
  function loadCode(): JournalEntry[] {
    return JSON.parse(readFileSync(CODE_FIXTURE, "utf8")) as JournalEntry[];
  }

  test("the checked-in code fixture verifies against a fresh Dispatch (sandbox replays deterministically)", () => {
    expect(verify(loadCode()).ok).toBe(true);
  });

  test("a freshly recorded code session re-verifies (run_code + execution grading are replay-stable)", () => {
    const { d } = mk();
    recordCodeSession(d);
    const ok = verify(d.journal.read("code-fix")).ok;
    d.disposeSandbox();
    expect(ok).toBe(true);
  });

  test("the recording captures a run_code call and both grade outcomes", () => {
    const entries = loadCode();
    expect(entries.some((e) => e.request.method === "runCode")).toBe(true);
    const grades = entries.filter((e) => e.request.method === "gradeCodeAttempt");
    expect(grades.length).toBe(2);
    // The first prediction (42) is correct; the second (13) is wrong.
    const verdicts = grades.map((e) =>
      e.response.result.outcome === "ok"
        ? (e.response.result.value as { correct: boolean }).correct
        : null,
    );
    expect(verdicts).toEqual([true, false]);
  });

  // The v0.2 set_wake_policy fixture (step 4): a session that applies per-session wake overrides,
  // records struggle, and re-clears the overrides. The wake-policy calls are journaled like any
  // dispatch call, so verification replay re-drives them byte-identically over a fresh DB.
  const WAKE_FIXTURE = join(import.meta.dir, "fixtures", "wake-fix.json");
  function loadWake(): JournalEntry[] {
    return JSON.parse(readFileSync(WAKE_FIXTURE, "utf8")) as JournalEntry[];
  }

  test("the checked-in wake-policy fixture verifies against a fresh Dispatch", () => {
    expect(verify(loadWake()).ok).toBe(true);
  });

  test("a freshly recorded wake-policy session re-verifies (overrides are replay-stable)", () => {
    const { d } = mk();
    recordWakePolicySession(d);
    expect(verify(d.journal.read("wake-fix")).ok).toBe(true);
  });

  test("the recording captures the wake-policy overrides and the unknown-kind Refusal", () => {
    const entries = loadWake();
    const calls = entries.filter((e) => e.request.method === "setWakePolicy");
    // Three setWakePolicy calls: suppress, the unknown-kind (Refused), and the clear.
    expect(calls.length).toBe(3);
    const refused = calls.filter((e) => e.response.result.outcome === "refusal");
    expect(refused.length).toBe(1);
    if (refused[0]?.response.result.outcome === "refusal") {
      expect(refused[0].response.result.refusal.refused).toBe("setWakePolicy");
    }
  });

  // The v0.2 daemon-judge fixture (step 5): an explain-back session judged ONLINE — two judged Items
  // enqueued via offline review, drained by the `judge` caller (one confident grade, one below-floor
  // defer-to-learner with the learner's self-grade). The judge routes are journaled like any dispatch
  // call (the verdicts are supplied directly, deterministically), so verification replay re-drives the
  // whole drain byte-identically. A feature isn't done until a recorded session exercises it in replay.
  const JUDGE_FIXTURE = join(import.meta.dir, "fixtures", "judge-fix.json");
  function loadJudge(): JournalEntry[] {
    return JSON.parse(readFileSync(JUDGE_FIXTURE, "utf8")) as JournalEntry[];
  }

  test("the checked-in judge fixture verifies against a fresh Dispatch", () => {
    expect(verify(loadJudge()).ok).toBe(true);
  });

  test("a freshly recorded judge session re-verifies (the judge drain is replay-stable)", () => {
    const { d } = mk();
    recordJudgeSession(d);
    expect(verify(d.journal.read("judge-fix")).ok).toBe(true);
  });

  test("the recording captures a confident grade and a below-floor defer", () => {
    const entries = loadJudge();
    const submits = entries.filter((e) => e.request.method === "judgeSubmit");
    expect(submits.length).toBe(2);
    const outcomes = submits.map((e) =>
      e.response.result.outcome === "ok"
        ? (e.response.result.value as { graded: boolean }).graded
        : null,
    );
    // The first verdict graded (confident); the second deferred to the learner (below the floor).
    expect(outcomes).toEqual([true, false]);
    // The learner then self-graded the deferred row.
    expect(entries.some((e) => e.request.method === "judgeSelfGrade")).toBe(true);
  });
});

describe("Playback replay (timed feed for UI iteration, step 5)", () => {
  test("delays come from the recorded clock, scaled by speed; first step has no delay", () => {
    const { d } = mk();
    recordSampleSession(d);
    const steps = playback(d.journal.read("fix-sess"), 1);
    expect(steps[0]?.delayMs).toBe(0);
    expect(steps.every((s) => s.delayMs >= 0)).toBe(true);
    const fast = playback(d.journal.read("fix-sess"), 2);
    // Twice the speed halves every gap.
    for (let i = 1; i < steps.length; i++) {
      expect(fast[i]?.delayMs).toBeCloseTo((steps[i]?.delayMs ?? 0) / 2, 5);
    }
  });

  test("playback runs no daemon logic — it echoes the recorded envelopes", () => {
    const { d } = mk();
    recordSampleSession(d);
    const recorded = d.journal.read("fix-sess");
    const steps = playback(recorded);
    expect(steps.map((s) => s.entry.request.callId)).toEqual(recorded.map((e) => e.request.callId));
  });
});

// Touch the Registrar export so a regression that breaks the barrel is caught here too.
test("the Registrar is exported from the package barrel", () => {
  expect(typeof Registrar).toBe("function");
});

describe("upsertConcept resolves the Track from the session when none is given (live-tutor path)", () => {
  test("a Concept upserted with no `track` attaches to the session's Track", () => {
    const { db, d } = mk();
    const S = "s1";
    const ctx = (m: string, p: unknown, t: number, id: string) => d.handle(req(m, p, t, id, S));
    ctx("openTrack", { id: "t", topic: "Rust", session: S }, 1000, "0");
    ctx("openSession", { id: S, track: "t" }, 1001, "1");
    // The live tutor never names the Track slug (it cannot know it); omitting `track` must resolve
    // it from the session, not fail the FK with an invented id.
    const r = ctx(
      "upsertConcept",
      { id: "c", label: "Ownership", prereqs: [], session: S },
      1002,
      "2",
    );
    expect(r.result.outcome).toBe("ok");
    const row = db
      .query<{ track_id: string }, [string]>("SELECT track_id FROM concepts WHERE id = ?")
      .get("c");
    expect(row?.track_id).toBe("t");
  });
});

describe("placeTrack groups a Track under a Subject and returns sibling Concepts (v0.4; ADR-0022)", () => {
  test("placeTrack slugs the Subject label, places the session's Track, and lists it via `subjects`", () => {
    const { d } = mk();
    const S = "s1";
    const ctx = (m: string, p: unknown, t: number, id: string) => d.handle(req(m, p, t, id, S));
    ctx("openTrack", { id: "t", topic: "Rust ownership", session: S }, 1000, "0");
    ctx("openSession", { id: S, track: "t" }, 1001, "1");
    const r = ctx("placeTrack", { subject: "Rust", session: S }, 1002, "2");
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome === "ok") {
      const v = r.result.value as { handle: string; subject: string; siblings: unknown[] };
      expect(v.handle).toBe("t"); // the stable opaque TrackHandle = the session's Track id (bug H2)
      expect(v.subject).toBe("subject:rust"); // label slugged to a stable id
      expect(v.siblings).toEqual([]); // no sibling Tracks yet
    }
    const subs = ctx("subjects", {}, 1003, "3");
    expect(subs.result.outcome === "ok" ? subs.result.value : null).toEqual({
      subjects: [{ id: "subject:rust", label: "Rust" }],
    });
  });
});

describe("placeTrack surfaces a sibling Track's Concepts once two Tracks share a Subject (v0.4)", () => {
  test("the second Track placed under the same Subject sees the first Track's Concepts", () => {
    const { d } = mk();
    const ctx = (m: string, p: unknown, t: number, id: string, S: string) =>
      d.handle(req(m, p, t, id, S));
    // Track 1 (ownership) under "Rust", with a Concept (track resolved from the session).
    ctx("openTrack", { id: "t1", topic: "Rust ownership", session: "sa" }, 1000, "0", "sa");
    ctx("openSession", { id: "sa", track: "t1" }, 1001, "1", "sa");
    ctx(
      "upsertConcept",
      { id: "c_move", label: "Move semantics", prereqs: [], session: "sa" },
      1002,
      "2",
      "sa",
    );
    ctx("placeTrack", { subject: "Rust", session: "sa" }, 1003, "3", "sa");
    // Track 2 (testing) under the SAME Subject — placeTrack returns the sibling's Concept.
    ctx("openTrack", { id: "t2", topic: "Rust testing", session: "sb" }, 1004, "4", "sb");
    ctx("openSession", { id: "sb", track: "t2" }, 1005, "5", "sb");
    const r = ctx("placeTrack", { subject: "Rust", session: "sb" }, 1006, "6", "sb");
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome === "ok") {
      const sibs = (r.result.value as { siblings: { concept: string; label: string }[] }).siblings;
      expect(sibs.map((s) => s.concept)).toEqual(["c_move"]);
      expect(sibs[0]?.label).toBe("Move semantics");
    }
  });
});

describe("stable TrackHandle threads through the curriculum routes (bug H2)", () => {
  // placeTrack hands back the opaque handle (the Track id); the agent threads THAT exact token into
  // every later curriculum route instead of re-inventing a prose `track` the FK rejects. Here the
  // handle returned by placeTrack drives proposeSyllabus/ratifySyllabus/progressSyllabus — the path
  // that, before H2, produced 15 FK errors and ML→Math subject drift.
  test("the handle from placeTrack drives proposeSyllabus → ratify → progress with no FK churn", () => {
    const { d } = mk();
    const S = "sh";
    const ctx = (m: string, p: unknown, t: number, id: string) => d.handle(req(m, p, t, id, S));
    ctx("openTrack", { id: "trk-rust", topic: "Rust", session: S }, 1000, "0");
    ctx("openSession", { id: S, track: "trk-rust" }, 1001, "1");
    ctx("upsertConcept", { id: "c1", label: "Ownership", prereqs: [], session: S }, 1002, "2");
    ctx("upsertConcept", { id: "c2", label: "Borrows", prereqs: [], session: S }, 1003, "3");
    const placed = ctx("placeTrack", { subject: "Rust", session: S }, 1004, "4");
    expect(placed.result.outcome).toBe("ok");
    const handle =
      placed.result.outcome === "ok" ? (placed.result.value as { handle: string }).handle : "";
    expect(handle).toBe("trk-rust");
    // Thread the handle (not prose) through the curriculum routes — each succeeds against the real Track.
    expect(
      ctx("proposeSyllabus", { track: handle, concepts: ["c1", "c2"], session: S }, 1005, "5")
        .result.outcome,
    ).toBe("ok");
    expect(
      ctx("ratifySyllabus", { track: handle, approved: ["c1", "c2"] }, 1006, "6").result.outcome,
    ).toBe("ok");
    expect(
      ctx("progressSyllabus", { track: handle, concept: "c1", status: "in_progress" }, 1007, "7")
        .result.outcome,
    ).toBe("ok");
  });
});

describe("mintMisconception closes the propose-refusal loop with a daemon-owned slug (bugs H3/H4)", () => {
  // Before H3 the first propose was always refused for an invented tag the agent had no tool to create
  // (15 refusals → retry latency tax). The mintMisconception route IS that tool; H4 makes the daemon own
  // the slug so a typo never forks the vocabulary, and the route echoes the canonical tag back.
  function setup() {
    const { d } = mk();
    const S = "sm";
    const ctx = (m: string, p: unknown, t: number, id: string) => d.handle(req(m, p, t, id, S));
    ctx("openTrack", { id: "t", topic: "Rust", session: S }, 1000, "0");
    ctx("openSession", { id: S, track: "t" }, 1001, "1");
    ctx("upsertConcept", { id: "c1", label: "Move", prereqs: [], session: S }, 1002, "2");
    ctx("openActivity", { id: "a1", session: S, kind: "quiz" }, 1003, "3");
    return { d, S, ctx };
  }
  const proposeWith = (tags: string[], S: string) => ({
    proposal: {
      id: "i",
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["c1"],
      activityId: "a1",
      difficultyEstimate: "struggled",
      suggestedMisconceptions: tags,
    },
    session: S,
  });

  test("H4: mint canonicalizes the agent's label to a stable tag and reports created", () => {
    const { ctx, S } = setup();
    const r = ctx(
      "mintMisconception",
      { track: "t", label: "Borrow vs Move!", description: "conflated", session: S },
      1004,
      "4",
    );
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome === "ok") {
      const v = r.result.value as { track: string; tag: string; created: boolean };
      expect(v.tag).toBe("borrow_vs_move"); // typed prose normalized to a canonical tag, not stored raw
      expect(v.created).toBe(true);
    }
    // A re-mint of the SAME idea (different casing/spacing) resolves to the same tag and is idempotent.
    const again = ctx(
      "mintMisconception",
      { track: "t", label: "borrow vs move", description: "x", session: S },
      1005,
      "5",
    );
    expect(
      again.result.outcome === "ok" ? (again.result.value as { created: boolean }).created : null,
    ).toBe(false);
  });

  test("H3: mint-then-propose succeeds in ONE round-trip; the agent references the canonical tag", () => {
    const { ctx, S } = setup();
    ctx(
      "mintMisconception",
      { track: "t", label: "borrow vs move", description: "conflated", session: S },
      1004,
      "4",
    );
    // Propose referencing the human label — the propose seam slugs it the SAME way, so it resolves to the
    // minted tag and is accepted (no failed first round-trip).
    const ok = ctx("propose", proposeWith(["Borrow vs Move"], S), 1005, "5");
    expect(ok.result.outcome).toBe("ok");
  });

  test("the route resolves the session's Track when given any handle (no FK wedge on a wrong guess)", () => {
    const { ctx, S } = setup();
    const r = ctx(
      "mintMisconception",
      { track: "not-a-real-track", label: "alias confusion", description: "x", session: S },
      1004,
      "4",
    );
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome === "ok") expect((r.result.value as { track: string }).track).toBe("t");
  });
});

describe("recentStruggles resolves the session's Track and returns its struggles (v0.4b; ADR-0018)", () => {
  test("a wrong attempt surfaces as a struggle with the Item's prompt; a sessionless track returns empty", () => {
    const { d, S } = seeded(); // session "s1", track "t", concept "c", proposed item "i" (prompt "Which?")
    const ctx = (m: string, p: unknown, t: number, id: string) => d.handle(req(m, p, t, id, S));
    const wrong = {
      kind: "attempted",
      item: "i",
      activity: "a",
      response: "b",
      outcome: { adapter: "deterministic", correct: false },
      hintsUsed: 0,
      context: "lesson",
    };
    ctx("record", { signal: wrong, session: S }, 1005, "5");
    const r = ctx("recentStruggles", { session: S }, 1006, "6");
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome === "ok") {
      const struggles = (
        r.result.value as {
          struggles: { item: string; prompt: string; grade: string; whenMs: number }[];
        }
      ).struggles;
      expect(struggles).toEqual([{ item: "i", prompt: "Which?", grade: "again", whenMs: 1005 }]);
    }
  });

  test("a session with no Track returns an empty struggle list, never a crash", () => {
    const { d } = mk();
    const S = "noTrack";
    // openSession requires a Track, so a session that names a Track but has no graded Items still
    // resolves; a session never opened resolves to null Track -> empty. Use an unknown session id.
    const r = d.handle(req("recentStruggles", { session: S }, 1000, "0", S));
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome === "ok") {
      expect((r.result.value as { struggles: unknown[] }).struggles).toEqual([]);
    }
  });
});

describe("decayForecast resolves the Track and returns per-Concept decay numbers (v0.4 exit #3)", () => {
  type Forecast = { concept: string; retention: number; dropInDays: number }[];
  function forecastOf(r: DispatchResponse): Forecast {
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome !== "ok") throw new Error("unreachable");
    return (r.result.value as { forecast: Forecast }).forecast;
  }

  // Ratify + schedule the seeded item "i" (concept "c"), attempt it correct a day later so it has
  // FSRS evidence, and read the forecast. Track resolves from the context session (the agent path).
  function attempted() {
    const { d, S } = seeded(); // session s1, track t, concept c, proposed item i
    const ctx = (m: string, p: unknown, t: number, id: string) => d.handle(req(m, p, t, id, S));
    ctx("closeActivity", { id: "a" }, 1005, "5");
    ctx("ratify", { item: "i", verdict: "kept" }, 1006, "6");
    ctx("schedule", { item: "i" }, 1007, "7");
    ctx(
      "record",
      {
        signal: {
          kind: "attempted",
          item: "i",
          activity: "a",
          response: "a",
          outcome: { adapter: "deterministic", correct: true },
          hintsUsed: 0,
          context: "lesson",
        },
        session: S,
      },
      1008 + 86_400_000,
      "8",
    );
    return { d, S, ctx };
  }

  test("an attempted Concept surfaces with a future drop; the agent path resolves the Track from the session", () => {
    const { d, S } = attempted();
    const fc = forecastOf(d.handle(req("decayForecast", {}, 2_000_000 + 86_400_000, "9", S)));
    expect(fc).toHaveLength(1);
    expect(fc[0]?.concept).toBe("c");
    expect(fc[0]?.dropInDays).toBeGreaterThan(0);
  });

  test("an explicit `track` param wins (the display-only renderer/CLI path, no session needed)", () => {
    const { d } = attempted();
    // No calling session at all — the explicit track drives the read (display-only posture).
    const fc = forecastOf(
      d.handle(req("decayForecast", { track: "t" }, 2_000_000 + 86_400_000, "10", undefined)),
    );
    expect(fc.map((f) => f.concept)).toEqual(["c"]);
  });

  test("deterministic: the same daemon state at the same tick yields a byte-identical forecast", () => {
    const { d } = attempted();
    const at = 2_000_000 + 86_400_000;
    const a = d.handle(req("decayForecast", { track: "t" }, at, "11", undefined));
    const b = d.handle(req("decayForecast", { track: "t" }, at, "12", undefined));
    expect(JSON.stringify(a.result)).toBe(JSON.stringify(b.result));
  });

  test("a sessionless, trackless request yields an empty forecast, never a crash", () => {
    const { d } = mk();
    const fc = forecastOf(d.handle(req("decayForecast", {}, 1000, "0", undefined)));
    expect(fc).toEqual([]);
  });

  test("an out-of-range threshold is refused at the schema seam, never a throw", () => {
    const { d } = mk();
    const r = d.handle(req("decayForecast", { threshold: 1.5 }, 1000, "0", "s"));
    expect(r.result.outcome).toBe("refusal");
  });
});

describe("conceptGraph + listMisconceptions power the open learner-model screen (D-9; v0.4)", () => {
  function okValue(r: DispatchResponse): Record<string, unknown> {
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome !== "ok") throw new Error("unreachable");
    return r.result.value as Record<string, unknown>;
  }

  // Ratify + schedule the seeded item "i" (concept "c"), attempt it correct so the Concept has evidence,
  // and add a second Concept with "c" as a prerequisite plus a minted misconception.
  function modeled() {
    const { d, S } = seeded(); // session s1, track t, concept c, proposed item i
    const ctx = (m: string, p: unknown, t: number, id: string) => d.handle(req(m, p, t, id, S));
    ctx("closeActivity", { id: "a" }, 1005, "5");
    ctx("ratify", { item: "i", verdict: "kept" }, 1006, "6");
    ctx("schedule", { item: "i" }, 1007, "7");
    ctx(
      "upsertConcept",
      { id: "c2", label: "Lifetimes", track: "t", prereqs: ["c"], session: S },
      1007,
      "7b",
    );
    ctx(
      "mintMisconception",
      { track: "t", label: "borrow-after-move", description: "moved is dead", session: S },
      1008,
      "8m",
    );
    ctx(
      "record",
      {
        signal: {
          kind: "attempted",
          item: "i",
          activity: "a",
          response: "a",
          outcome: { adapter: "deterministic", correct: true },
          hintsUsed: 0,
          context: "lesson",
        },
        session: S,
      },
      1008 + 86_400_000,
      "8",
    );
    return { d };
  }

  test("conceptGraph returns every Concept with mastery + decay + prereq ids, by an explicit track", () => {
    const { d } = modeled();
    const v = okValue(
      d.handle(req("conceptGraph", { track: "t" }, 2_000_000 + 86_400_000, "9", undefined)),
    );
    const concepts = v.concepts as {
      id: string;
      mastery?: number;
      dropInDays?: number;
      prereqs: string[];
    }[];
    expect(concepts.map((c) => c.id)).toEqual(["c", "c2"]);
    expect(concepts[0]?.mastery).toBeGreaterThan(0); // attempted
    expect(concepts[0]?.dropInDays).toBeGreaterThan(0); // future drop
    expect(concepts[1]?.mastery).toBeUndefined(); // unexplored, never a fake 0
    expect(concepts[1]?.prereqs).toEqual(["c"]);
  });

  test("listMisconceptions returns the Track's tags, label + description", () => {
    const { d } = modeled();
    const v = okValue(
      d.handle(req("listMisconceptions", { track: "t" }, 2_000_000, "10", undefined)),
    );
    const m = v.misconceptions as { label: string; description: string }[];
    expect(m.map((x) => x.label)).toEqual(["borrow-after-move"]);
    expect(m[0]?.description).toBe("moved is dead");
  });

  test("deterministic: the same state at the same tick yields a byte-identical graph", () => {
    const { d } = modeled();
    const at = 2_000_000 + 86_400_000;
    const a = d.handle(req("conceptGraph", { track: "t" }, at, "11", undefined));
    const b = d.handle(req("conceptGraph", { track: "t" }, at, "12", undefined));
    expect(JSON.stringify(a.result)).toBe(JSON.stringify(b.result));
  });

  test("an unknown Track yields an empty graph and no misconceptions, never a crash", () => {
    const { d } = mk();
    expect(
      okValue(d.handle(req("conceptGraph", { track: "ghost" }, 1000, "0", undefined)))
        .concepts as unknown[],
    ).toEqual([]);
    expect(
      okValue(d.handle(req("listMisconceptions", { track: "ghost" }, 1000, "1", undefined)))
        .misconceptions as unknown[],
    ).toEqual([]);
  });
});

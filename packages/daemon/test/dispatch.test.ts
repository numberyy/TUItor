import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatchResponse } from "@tuitor/schemas";
import { Dispatch, type JournalEntry, openDb, playback, Registrar, verify } from "../src/index";
import { HINTS, MCQ, REF, recordSampleSession, req } from "./helpers";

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

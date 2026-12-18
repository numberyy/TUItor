import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type DispatchResponse, PROTOCOL_VERSION } from "@tuitor/schemas";
import { Dispatch, type JournalEntry, openDb, Registrar, verify } from "../src/index";
import { freeQuestion, PLAN, recordLessonSession, req } from "./helpers";

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

// A lesson Track with its plan set: a session worth of records to operate on.
function seeded() {
  const { db, d } = mk();
  const S = "s1";
  const call = (m: string, p: unknown, t: number, id: string, caller?: "renderer") =>
    d.handle(req(m, p, t, id, S, caller));
  call("learnTrack", { track: "t", topic: "Binary search", session: S }, 1000, "0", "renderer");
  call("tutorTurn", { turn: 1, plan: PLAN, question: freeQuestion("halving") }, 1001, "1");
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
    expect(expectRefusal(d.handle({ not: "a request" })).refusal.refused).toBe(
      "malformed envelope",
    );
  });

  test("a wrong protocol version fails parse and is Refused", () => {
    const { d } = mk();
    const r = d.handle({ ...req("tracks", {}, 1, "x"), protocolVersion: 999 });
    expect(expectRefusal(r).refusal.refused).toBe("malformed envelope");
  });

  test("an unknown caller fails envelope parse and is Refused", () => {
    const { d } = mk();
    const r = d.handle({ ...req("tracks", {}, 1, "x"), caller: "intruder" });
    expect(expectRefusal(r).refusal.refused).toBe("malformed envelope");
  });

  test("an unknown method is Refused with the known list as the alternative", () => {
    const { d } = mk();
    const ref = expectRefusal(d.handle(req("teleport", {}, 1, "x", "s")));
    expect(ref.refusal.refused).toBe("teleport");
    expect(ref.refusal.permitted[0]?.description).toContain("tutorTurn");
  });

  test("malformed params at a known method Refuse cleanly, never crash", () => {
    const { d } = mk();
    const ref = expectRefusal(d.handle(req("skillMap", { track: 42 }, 1, "x", "s")));
    expect(ref.refusal.refused).toBe("skillMap");
    expect(ref.refusal.reason.startsWith("malformed params:")).toBe(true);
  });

  test("a route a caller may not call is Refused before its handler runs", () => {
    const { d, S } = seeded();
    const ref = expectRefusal(
      d.handle(req("answer", { kind: "text", text: "hi" }, 1002, "a", S, "agent")),
    );
    expect(ref.refusal.reason).toContain("renderer-only route");
    const turn = expectRefusal(
      d.handle(
        req("tutorTurn", { turn: 2, question: freeQuestion("halving") }, 1003, "b", S, "mcp"),
      ),
    );
    expect(turn.refusal.reason).toContain("agent-only route");
  });
});

describe("Dispatch routing carries the Registrar's Refusals through unchanged", () => {
  test("a stale turn number returns the Registrar's structured Refusal", () => {
    const { d, S } = seeded();
    const ref = expectRefusal(
      d.handle(req("tutorTurn", { turn: 1, question: freeQuestion("halving") }, 1002, "r", S)),
    );
    expect(ref.refusal.refused).toBe("tutorTurn");
    expect(ref.refusal.permitted[0]?.method).toBe("tutorTurn");
  });

  test("opening a session on a Track that does not exist is Refused", () => {
    const { d } = mk();
    const ref = expectRefusal(d.handle(req("openSession", { id: "s", track: "ghost" }, 1, "o")));
    expect(ref.refusal.reason).toContain("does not exist");
  });

  test("the happy path returns ok with the Registrar's value", () => {
    const { d } = seeded();
    const r = d.handle(req("tracks", {}, 1002, "t"));
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome === "ok") {
      expect(r.result.value).toEqual([
        { id: "t", topic: "Binary search", overall: 0, complete: false, due: 0 },
      ]);
    }
  });
});

describe("Journal round-trip and the whole-message invariant", () => {
  test("every Dispatch round-trip is journaled, full envelopes both directions", () => {
    const { d, S } = seeded();
    const entries = d.journal.read(S);
    expect(entries.length).toBe(2);
    for (const e of entries) {
      expect(e.request.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(e.response.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(e.session).toBe(S);
      expect(e.request).toHaveProperty("params");
      expect(e.request).toHaveProperty("context");
    }
  });

  test("journal timing comes from the injected clock, never wall-clock", () => {
    const { d } = mk();
    d.handle(req("learnTrack", { track: "t", topic: "x", session: "s" }, 424242, "c0", "s"));
    expect(d.journal.read("s")[0]?.recordedMs).toBe(424242);
  });

  test("identical requests under the same injected clock produce byte-identical journal rows", () => {
    const a = mk();
    const b = mk();
    recordLessonSession(a.d);
    recordLessonSession(b.d);
    a.d.disposeSandbox();
    b.d.disposeSandbox();
    expect(JSON.stringify(a.d.journal.read("lesson-fix"))).toBe(
      JSON.stringify(b.d.journal.read("lesson-fix")),
    );
  });

  test("a no-session read journals under no session and is excluded from a session read", () => {
    const { d, S } = seeded();
    d.handle(req("tracks", {}, 8, "m"));
    expect(d.journal.read(S).some((e) => e.request.method === "tracks")).toBe(false);
  });
});

describe("Rotation: keep the last N sessions full, thin older ones", () => {
  // KEEP_FULL = 20 (journal.ts). Boundary tests at exactly N and N+1.
  function recordN(d: Dispatch, count: number, first = 0) {
    for (let i = first; i < count; i++) {
      d.handle(
        req(
          "learnTrack",
          { track: `t${i}`, topic: "x", session: `s${i}` },
          i + 1,
          `c${i}`,
          `s${i}`,
        ),
      );
    }
  }
  // The raw stored response cell, null after thinning — read straight off the held db, bypassing
  // read()'s re-derivation of thinned rows.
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
    for (let i = 0; i < 20; i++) expect(rawResponse(db, `s${i}`)).not.toBeNull();
  });

  test("at N+1 sessions, exactly the oldest is thinned", () => {
    const { db, d } = mk();
    recordN(d, 21);
    d.journal.rotate();
    expect(rawResponse(db, "s0")).toBeNull();
    expect(rawResponse(db, "s1")).not.toBeNull();
    expect(rawResponse(db, "s20")).not.toBeNull();
  });

  // A value-bearing call in s0: openSession on a missing Track re-derives to a Refusal, which does
  // NOT match the thinned placeholder ({outcome:"ok",value:null}). Recording it as the OLDEST session
  // and padding past KEEP_FULL forces it to be thinned, so verify() must skip the diff and accept it
  // on a successful re-drive.
  function recordValueBearingThenPad(d: Dispatch, total: number) {
    d.handle(req("openSession", { id: "s0", track: "ghost" }, 1, "s0-0", "s0"));
    recordN(d, total, 1);
  }

  test("verify accepts a thinned value-bearing row (re-drive succeeds, no spurious divergence)", () => {
    const { d } = mk();
    recordValueBearingThenPad(d, 21);
    d.journal.rotate();
    const entries = d.journal.read("s0");
    expect(entries[0]?.thinned).toBe(true);
    expect(entries[0]?.response.result.outcome).toBe("ok");
    expect(verify(entries).ok).toBe(true);
  });

  test("a FULL value-bearing row still catches tampering (the skip is thinned-only)", () => {
    const { d } = mk();
    recordValueBearingThenPad(d, 20);
    d.journal.rotate();
    const entries = d.journal.read("s0");
    expect(entries[0]?.thinned).toBeUndefined();
    expect(verify(entries).ok).toBe(true);
    const target = entries[0];
    if (target) {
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

describe("Verification replay (ADR-0010)", () => {
  const FIXTURE = join(import.meta.dir, "fixtures", "lesson-fix.json");
  function loadFixture(): JournalEntry[] {
    return JSON.parse(readFileSync(FIXTURE, "utf8")) as JournalEntry[];
  }

  test("the checked-in lesson fixture verifies against a fresh Dispatch (the sandbox replays deterministically)", () => {
    expect(verify(loadFixture())).toEqual({ ok: true });
  });

  test("the fixture on disk is exactly what the recorder produces today", () => {
    const { d } = mk();
    recordLessonSession(d);
    d.disposeSandbox();
    expect(JSON.parse(JSON.stringify(d.journal.read("lesson-fix")))).toEqual(loadFixture());
  });

  test("the recording covers the turn loop, a daemon-graded mcq, a code answer and a code run", () => {
    const entries = loadFixture();
    const answers = entries
      .filter((e) => e.request.method === "answer")
      .map((e) =>
        e.response.result.outcome === "ok"
          ? (e.response.result.value as { verdict?: string }).verdict
          : "refused",
      );
    expect(answers).toEqual([undefined, "correct", undefined, "partial"]);
    expect(entries.some((e) => e.request.method === "runCode")).toBe(true);
  });

  test("verification FAILS on a tampered fixture, naming the call that diverged", () => {
    const tampered = loadFixture();
    const target = tampered.find((e) => e.request.method === "skillMap");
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
});

test("the Registrar is exported from the package barrel", () => {
  expect(typeof Registrar).toBe("function");
});

import { describe, expect, test } from "bun:test";
import type { Digest, Event } from "@tuitor/schemas";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// set_wake_policy through Dispatch (v0.2; prerequisites §2): per-session overrides layered over
// the static wake table, journaled (it is a dispatch call), and cleared at session end. Plus the
// record-shaped struggle the daemon now composes into pushed Digests, and the propose-seam
// misconception-vocabulary gate. No ambient clock — every call carries its own nowMs.

function setupSession(d: Dispatch, session = "s") {
  let n = 0;
  const call = (
    method: string,
    params: unknown,
    nowMs: number,
    caller: "agent" | "renderer" = "agent",
  ) => d.handle(req(method, params, nowMs, `${session}-${n++}`, session, caller));
  call("openTrack", { id: "trk", topic: "Rust", session }, 1000);
  call("openSession", { id: session, track: "trk" }, 1001);
  call("upsertConcept", { id: "c1", label: "Borrowing", track: "trk", prereqs: [], session }, 1002);
  call("openActivity", { id: "a1", session, kind: "quiz" }, 1003);
  return call;
}

function answered(atMs: number, item = "i", correct = false): Event {
  return { kind: "quiz_answered", atMs, item, correct };
}

describe("setWakePolicy through Dispatch", () => {
  test("applying overrides returns the count and is reported ok", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    const res = call(
      "setWakePolicy",
      { overrides: { quiz_answered: { wake: "suppress" } } },
      2000,
    ).result;
    expect(res.outcome).toBe("ok");
    if (res.outcome === "ok") expect(res.value).toEqual({ applied: 1 });
  });

  test("a suppress override drops the wake a normally-coalescing event would queue", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    call("setWakePolicy", { overrides: { quiz_answered: { wake: "suppress" } } }, 2000);
    // A suppressed quiz answer feeds the EventDigest but produces no wake; flushing a window over
    // it (an idle tick is what would surface a burst) is not exercised here — we assert no wake now.
    call("emitEvent", { event: answered(3000) }, 3000, "renderer");
    expect(got).toHaveLength(0);
  });

  test("an override to immediate wakes a normally-coalescing event now", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    call("setWakePolicy", { overrides: { quiz_answered: { wake: "immediate" } } }, 2000);
    call("emitEvent", { event: answered(3000, "i", true) }, 3000, "renderer");
    expect(got).toHaveLength(1);
    expect(got[0]?.reason).toBe("mechanical_burst");
  });

  test("an unknown EventKind in the override map is refused (Zod), never a silent no-op", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    const res = call(
      "setWakePolicy",
      { overrides: { not_a_kind: { wake: "suppress" } } },
      2000,
    ).result;
    expect(res.outcome).toBe("refusal");
    if (res.outcome === "refusal") expect(res.refusal.refused).toBe("setWakePolicy");
  });

  test("overrides are cleared at session end (closeSession drops the EventDigest)", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    call("setWakePolicy", { overrides: { quiz_answered: { wake: "suppress" } } }, 2000);
    call("closeSession", { session: "s" }, 2500);
    // A fresh session reusing the same id starts from the static table, not the prior overrides.
    setupSession(d, "s");
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // quiz_answered coalesces again (default), so it queues into a window rather than being dropped;
    // an immediate learner message flushes it, proving the prior suppress override did not survive.
    d.handle(req("emitEvent", { event: answered(4000) }, 4000, "s-x", "s", "renderer"));
    d.handle(
      req(
        "emitEvent",
        { event: { kind: "learner_message", atMs: 4001, text: "hi" } },
        4001,
        "s-y",
        "s",
        "renderer",
      ),
    );
    // Two Digests: the flushed burst (the no-longer-suppressed quiz answer) then the message.
    expect(got.map((g) => g.reason)).toEqual(["mechanical_burst", "learner_message"]);
  });

  test("a wake-policy call with no session is refused", () => {
    const d = new Dispatch(openDb(":memory:"));
    const res = d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: "np",
      caller: "agent",
      method: "setWakePolicy",
      params: { overrides: {} },
      context: { nowMs: 1000 },
    }).result;
    expect(res.outcome).toBe("refusal");
  });
});

describe("propose seam validates struggle-seeded misconception refs (plans/11 §5)", () => {
  const proposeWith = (tags: string[]) => ({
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
    session: "s",
  });

  test("an unknown misconception tag is refused with the mint alternative", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    const res = call("propose", proposeWith(["borrow_vs_move"]), 2000).result;
    expect(res.outcome).toBe("refusal");
    if (res.outcome === "refusal") {
      expect(res.refusal.refused).toBe("propose");
      expect(res.refusal.permitted[0]?.method).toBe("mintMisconception");
    }
  });

  test("a tag minted on the Track first is accepted", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    call(
      "mintMisconception",
      { track: "trk", label: "borrow_vs_move", description: "conflated", session: "s" },
      1999,
    );
    const res = call("propose", proposeWith(["borrow_vs_move"]), 2000).result;
    expect(res.outcome).toBe("ok");
  });

  test("no suggested misconceptions skips the gate entirely (a normal propose still works)", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    const res = call(
      "propose",
      {
        proposal: {
          id: "i",
          graderType: "deterministic",
          prompt: "Which?",
          body: MCQ,
          hints: HINTS,
          artifactRef: REF,
          conceptLinks: ["c1"],
          activityId: "a1",
        },
        session: "s",
      },
      2000,
    ).result;
    expect(res.outcome).toBe("ok");
  });
});

describe("struggle composition flows into pushed Digests", () => {
  test("a record-shaped wrong-streak rides the Digest the daemon pushes", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    // Propose + two wrong attempts so the Registrar derives a record-shaped wrong-streak.
    call(
      "propose",
      {
        proposal: {
          id: "i",
          graderType: "deterministic",
          prompt: "Which?",
          body: MCQ,
          hints: HINTS,
          artifactRef: REF,
          conceptLinks: ["c1"],
          activityId: "a1",
        },
        session: "s",
      },
      2000,
    );
    const wrong = {
      kind: "attempted" as const,
      item: "i",
      activity: "a1",
      response: "b",
      outcome: { adapter: "deterministic" as const, correct: false },
      hintsUsed: 0,
      context: "lesson" as const,
    };
    call("record", { signal: wrong, session: "s" }, 2100);
    call("record", { signal: wrong, session: "s" }, 2200);
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // A learner message wakes immediately; the daemon composes the record-shaped struggle into it.
    call(
      "emitEvent",
      { event: { kind: "learner_message", atMs: 3000, text: "stuck" } },
      3000,
      "renderer",
    );
    expect(got).toHaveLength(1);
    expect(got[0]?.struggle?.wrongStreaks).toEqual([{ item: "i", streak: 2 }]);
  });

  test("a learner's quiz answer (renderer record) wakes the agent; the agent's own record does not", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    call(
      "propose",
      {
        proposal: {
          id: "i",
          graderType: "deterministic",
          prompt: "Which?",
          body: MCQ,
          hints: HINTS,
          artifactRef: REF,
          conceptLinks: ["c1"],
          activityId: "a1",
        },
        session: "s",
      },
      2000,
    );
    const attempt = (correct: boolean) => ({
      kind: "attempted" as const,
      item: "i",
      activity: "a1",
      response: "x",
      outcome: { adapter: "deterministic" as const, correct },
      hintsUsed: 0,
      context: "lesson" as const,
    });
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // The AGENT recording an attempt must NOT wake itself (it has a `record` tool) — no quiz_answered.
    call("record", { signal: attempt(true), session: "s" }, 2100, "agent");
    // The LEARNER answering an interactive quiz (renderer caller) emits a coalesced quiz_answered…
    call("record", { signal: attempt(false), session: "s" }, 2200, "renderer");
    // …flushed when the learner then types (immediate wake). Exactly one quiz_answered rides through:
    // the renderer answer, never the agent's own record.
    call(
      "emitEvent",
      { event: { kind: "learner_message", atMs: 3000, text: "why?" } },
      3000,
      "renderer",
    );
    const answered = got
      .flatMap((dg) => dg.summaries)
      .filter((s) => s.startsWith("quiz i answered"));
    expect(answered).toEqual(["quiz i answered incorrectly"]);
  });

  test("a self-asserted answer (flashcard/short-answer self-grade) also wakes the agent", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = setupSession(d);
    call(
      "propose",
      {
        proposal: {
          id: "i",
          graderType: "deterministic",
          prompt: "Which?",
          body: MCQ,
          hints: HINTS,
          artifactRef: REF,
          conceptLinks: ["c1"],
          activityId: "a1",
        },
        session: "s",
      },
      2000,
    );
    const selfGraded = (selfGrade: "again" | "good") => ({
      kind: "attempted" as const,
      item: "i",
      activity: "a1",
      response: "recalled it",
      outcome: { adapter: "self_asserted" as const, selfGrade },
      hintsUsed: 0,
      context: "lesson" as const,
    });
    const got: Digest[] = [];
    d.subscribe("s", (dg) => got.push(dg));
    // A flashcard self-grade is the ONLY way to grade a flashcard — it must wake the agent too.
    // "again" maps to a struggle (incorrect); "good"/"easy" would map to correct.
    call("record", { signal: selfGraded("again"), session: "s" }, 2200, "renderer");
    call(
      "emitEvent",
      { event: { kind: "learner_message", atMs: 3000, text: "next" } },
      3000,
      "renderer",
    );
    const answered = got
      .flatMap((dg) => dg.summaries)
      .filter((s) => s.startsWith("quiz i answered"));
    expect(answered).toEqual(["quiz i answered incorrectly"]);
  });
});

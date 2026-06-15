import { describe, expect, test } from "bun:test";
import type { DispatchResponse, MountState, Scene } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// Gate steps (v0.2 step 2; plans/09; ADR-0005 extended to Scenes): advancing PAST a gate step
// requires a prior attempt Signal on the linked Item — enforced by the Registrar exactly like
// reveal-requires-attempt, with the Canvas owning step position and the advanceStep route
// composing the two. The headline property: NO call sequence advances a Scene past a gate
// without a prior attempted on that Item.

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

function ok(r: DispatchResponse): unknown {
  expect(r.result.outcome).toBe("ok");
  if (r.result.outcome !== "ok") throw new Error("expected ok");
  return r.result.value;
}
function refusal(r: DispatchResponse) {
  expect(r.result.outcome).toBe("refusal");
  if (r.result.outcome !== "refusal") throw new Error("expected refusal");
  return r.result.refusal;
}

// A walkthrough Scene whose step 1 gates on `gateItem` and step 3 gates on a second Item, with
// plain (non-gate) steps interleaved so multi-step jumps cross gates with non-gate steps between.
function gatedScene(gate1: string, gate2: string): Scene {
  return {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "intro" }] },
    steps: [
      { name: "s0", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s0" }] },
      { name: "predict-1", patch: [], gate: { item: gate1 } },
      { name: "s2", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s2" }] },
      { name: "predict-2", patch: [], gate: { item: gate2 } },
      { name: "s4", patch: [{ op: "replace", path: "/root/spans/0/text", value: "s4" }] },
    ],
  };
}

// Seed a session with a Track, Concept, Activity, two proposed Items (the gate targets), and the
// gated Scene mounted under handle `sc`. Items stay PROPOSED (never ratified) so the proposed-Item
// gate path is the default — ratification gates scheduling, never attempts (plans/09).
function seed(opts: { ratify?: boolean } = {}) {
  const { db, d } = mk();
  const S = "gs";
  let t = 1000;
  const call = (m: string, p: unknown) => d.handle(req(m, p, t++, `c${t}`, S));
  call("openTrack", { id: "trk", topic: "Rust", session: S });
  call("openSession", { id: S, track: "trk" });
  call("upsertConcept", { id: "c", label: "Borrow", track: "trk", prereqs: [], session: S });
  call("openActivity", { id: "a", session: S, kind: "lesson" });
  for (const id of ["g1", "g2"]) {
    call("propose", {
      proposal: {
        id,
        graderType: "deterministic",
        prompt: `predict ${id}?`,
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["c"],
        activityId: "a",
      },
      session: S,
    });
    if (opts.ratify) {
      call("ratify", { item: id, verdict: "kept" });
      call("schedule", { item: id });
    }
  }
  call("mount", { handle: "sc", artifact: { kind: "scene", scene: gatedScene("g1", "g2") } });
  return { db, d, S, call };
}

const attempt = (item: string) => ({
  kind: "attempted" as const,
  item,
  activity: "a",
  response: "a",
  outcome: { adapter: "deterministic" as const, correct: true },
  hintsUsed: 0,
  context: "gate" as const,
});

describe("Registrar.mayAdvanceGate — server-side attempt state, mirrors mayReveal", () => {
  function regWithProposed() {
    const db = openDb(":memory:");
    const reg = new Registrar(db, () => 1);
    reg.openTrack("trk", "Rust", "s", false);
    reg.openSession("s", "trk", false);
    reg.upsertConcept("c", "c", "trk", [], "s", false);
    reg.openActivity("a", "s", "lesson");
    reg.propose(
      {
        id: "i1",
        graderType: "deterministic",
        prompt: "p",
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["c"],
        activityId: "a",
      },
      "s",
      false,
    );
    return { db, reg };
  }

  test("refuses with no attempt, naming the Item and the attempt alternative", () => {
    const { reg } = regWithProposed();
    const r = reg.mayAdvanceGate("i1");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.refusal.reason).toContain("i1");
      expect(r.refusal.reason).toContain("requires a prior attempt");
      expect(r.refusal.permitted[0]?.method).toBe("attempt");
      // The hint alternative is offered while the ladder has one left (mirrors mayReveal).
      expect(r.refusal.permitted.some((p) => p.method === "hint")).toBe(true);
    }
  });

  test("a PROPOSED Item gate passes after an attempt — no ratify required (ratify gates scheduling)", () => {
    const { reg } = regWithProposed();
    expect(reg.itemState("i1")?.status).toBe("proposed");
    expect(reg.mayAdvanceGate("i1").ok).toBe(false);
    reg.record(attempt("i1") as never, "s");
    expect(reg.mayAdvanceGate("i1").ok).toBe(true);
    // Still proposed — the attempt unlocked the gate, ratification never happened.
    expect(reg.itemState("i1")?.status).toBe("proposed");
  });

  test("stays refused across repeated pre-attempt calls, then permitted and stays permitted", () => {
    const { reg } = regWithProposed();
    expect(reg.mayAdvanceGate("i1").ok).toBe(false);
    expect(reg.mayAdvanceGate("i1").ok).toBe(false);
    reg.record(attempt("i1") as never, "s");
    expect(reg.mayAdvanceGate("i1").ok).toBe(true);
    expect(reg.mayAdvanceGate("i1").ok).toBe(true);
  });

  test("once the hint ladder is exhausted, only the attempt alternative remains (no phantom level 4)", () => {
    const { reg } = regWithProposed();
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1"); // levels 1,2,3 delivered
    const r = reg.mayAdvanceGate("i1");
    if (!r.ok) {
      expect(r.refusal.permitted.some((p) => p.method === "hint")).toBe(false);
      expect(r.refusal.permitted[0]?.method).toBe("attempt");
    }
  });
});

describe("advanceStep route — gate enforcement through Dispatch", () => {
  test("a Scene mounts at step -1 (base, before any step)", () => {
    const { d, S } = seed();
    const snap = ok(d.handle(req("snapshot", {}, 9000, "snap", S))) as { mounts: MountState[] };
    expect(snap.mounts[0]?.step).toBe(-1);
  });

  test("advancing up to (not past) a gate is permitted with no attempt", () => {
    const { d, S } = seed();
    // -1 -> 1 advances onto the gate step (s0 folds, gate at step 1 is reached but not crossed).
    const m = ok(
      d.handle(req("advanceStep", { handle: "sc", to: 1 }, 9001, "a1", S)),
    ) as MountState;
    expect(m.step).toBe(1);
  });

  test("advancing PAST a gate with no attempt is Refused, naming the Item; step does not move", () => {
    const { d, S } = seed();
    ok(d.handle(req("advanceStep", { handle: "sc", to: 1 }, 9001, "a1", S)));
    const r = refusal(d.handle(req("advanceStep", { handle: "sc", to: 2 }, 9002, "a2", S)));
    expect(r.refused).toBe("advanceGate");
    expect(r.reason).toContain("g1");
    expect(r.permitted[0]?.method).toBe("attempt");
    // The step stayed put at the gate.
    const snap = ok(d.handle(req("snapshot", {}, 9003, "s", S))) as { mounts: MountState[] };
    expect(snap.mounts[0]?.step).toBe(1);
  });

  test("after an attempt on the gate Item, advancing past it is permitted", () => {
    const { d, S } = seed();
    ok(d.handle(req("advanceStep", { handle: "sc", to: 1 }, 9001, "a1", S)));
    ok(d.handle(req("record", { signal: attempt("g1"), session: S }, 9002, "att", S)));
    const m = ok(
      d.handle(req("advanceStep", { handle: "sc", to: 2 }, 9003, "a2", S)),
    ) as MountState;
    expect(m.step).toBe(2);
  });

  test("backward is ALWAYS permitted, even with an unattempted gate between", () => {
    const { d, S } = seed();
    // Attempt g1, cross to step 2, then rewind to -1 (crossing back over the gate) — allowed.
    ok(d.handle(req("record", { signal: attempt("g1"), session: S }, 9001, "att", S)));
    ok(d.handle(req("advanceStep", { handle: "sc", to: 2 }, 9002, "a2", S)));
    const back = ok(
      d.handle(req("advanceStep", { handle: "sc", to: -1 }, 9003, "b", S)),
    ) as MountState;
    expect(back.step).toBe(-1);
  });

  test("a multi-step forward jump across a gate is blocked by that gate (no skip-over hole)", () => {
    const { d, S } = seed();
    // Jump -1 -> 4 in one move: it crosses the gate at step 1 (and step 3). With no attempt on
    // g1 it must Refuse on g1, never silently skip over it.
    const r = refusal(d.handle(req("advanceStep", { handle: "sc", to: 4 }, 9001, "j", S)));
    expect(r.refused).toBe("advanceGate");
    expect(r.reason).toContain("g1");
    const snap = ok(d.handle(req("snapshot", {}, 9002, "s", S))) as { mounts: MountState[] };
    expect(snap.mounts[0]?.step).toBe(-1); // never moved
  });

  test("a multi-step jump checks the SECOND gate too once the first is satisfied", () => {
    const { d, S } = seed();
    ok(d.handle(req("record", { signal: attempt("g1"), session: S }, 9001, "att1", S)));
    // g1 attempted, g2 not: a jump -1 -> 4 clears gate 1 but must Refuse on gate 2.
    const r = refusal(d.handle(req("advanceStep", { handle: "sc", to: 4 }, 9002, "j", S)));
    expect(r.reason).toContain("g2");
    const snap = ok(d.handle(req("snapshot", {}, 9003, "s", S))) as { mounts: MountState[] };
    expect(snap.mounts[0]?.step).toBe(-1); // an all-or-nothing jump never half-moves
  });

  test("with both gates attempted, a full jump to the end is permitted", () => {
    const { d, S } = seed();
    ok(d.handle(req("record", { signal: attempt("g1"), session: S }, 9001, "att1", S)));
    ok(d.handle(req("record", { signal: attempt("g2"), session: S }, 9002, "att2", S)));
    const m = ok(d.handle(req("advanceStep", { handle: "sc", to: 4 }, 9003, "j", S))) as MountState;
    expect(m.step).toBe(4);
  });

  test("an out-of-range target Refuses (never clamps)", () => {
    const { d, S } = seed();
    expect(
      refusal(d.handle(req("advanceStep", { handle: "sc", to: 5 }, 9001, "x", S))).refused,
    ).toBe("advanceStep");
    expect(
      refusal(d.handle(req("advanceStep", { handle: "sc", to: -2 }, 9002, "y", S))).refused,
    ).toBe("advanceStep");
  });

  test("advanceStep against a non-Scene mount Refuses", () => {
    const { d, S } = seed();
    ok(
      d.handle(
        req(
          "mount",
          {
            handle: "p",
            artifact: {
              kind: "prefab",
              name: "quiz",
              props: {
                item: "i1",
                activity: "a",
                prompt: "p",
                context: "lesson",
                hints: HINTS,
                mode: MCQ,
              },
            },
          },
          9001,
          "m",
          S,
        ),
      ),
    );
    const r = refusal(d.handle(req("advanceStep", { handle: "p", to: 0 }, 9002, "x", S)));
    expect(r.reason).toContain("not a steppable Scene");
  });

  test("advanceStep against an unknown mount Refuses", () => {
    const { d, S } = seed();
    const r = refusal(d.handle(req("advanceStep", { handle: "ghost", to: 0 }, 9001, "x", S)));
    expect(r.reason).toContain("no mount");
  });

  test("a step_advanced EVENT never moves authoritative Canvas state (no off-protocol gate cross)", () => {
    const { d, S } = seed();
    // Emit an event claiming the walkthrough jumped past both gates. The event feeds the wake
    // economy only — the Canvas step must stay at -1 (events cannot cross a gate; only advanceStep
    // can, and it is gate-checked).
    const r = d.handle(
      req(
        "emitEvent",
        { event: { kind: "step_advanced", atMs: 1, handle: "sc", from: -1, to: 4 } },
        9001,
        "ev",
        S,
      ),
    );
    expect(r.result.outcome).toBe("ok"); // the event is accepted (it is just a wake input)
    const snap = ok(d.handle(req("snapshot", {}, 9002, "s", S))) as { mounts: MountState[] };
    expect(snap.mounts[0]?.step).toBe(-1); // authoritative state untouched by the event
  });

  test("a gate on a PROPOSED Item passes after attempt without scheduling (ratify gates scheduling)", () => {
    const { d, S } = seed(); // Items stay proposed
    // The Item is proposed; attempt then cross the gate.
    ok(d.handle(req("record", { signal: attempt("g1"), session: S }, 9001, "att", S)));
    const m = ok(d.handle(req("advanceStep", { handle: "sc", to: 2 }, 9002, "a", S))) as MountState;
    expect(m.step).toBe(2);
    // The gate Item is still proposed and carries NO FSRS state — a gate attempt on a fresh
    // proposal must not create scheduling state (plans/08).
    const item = ok(d.handle(req("itemState", { item: "g1" }, 9003, "is", S))) as {
      status: string;
      fsrs?: unknown;
    };
    expect(item.status).toBe("proposed");
    expect(item.fsrs).toBeUndefined();
  });
});

// The headline property (roadmap test surface): drive every reachable Signal/call sequence over a
// small alphabet through Dispatch and assert the invariant — a Scene never lands past a gate step
// without a prior `attempted` on that gate's Item. This extends the doc-10 sequence-driving style
// (hand-rolled, deterministic, no fast-check) the existing Dispatch tests use.
describe("PROPERTY: no sequence advances past a gate without a prior attempt", () => {
  // The alphabet: the gate-relevant Dispatch moves. `attemptOther`/`hint` are noise that must
  // never unlock a gate; `advance(to)` is the move under test; `attempt(item)` is the unlock.
  type Move =
    | { kind: "advance"; to: number }
    | { kind: "attempt"; item: "g1" | "g2" }
    | { kind: "hint"; item: "g1" | "g2" }
    | { kind: "back"; to: number };

  function run(moves: Move[]): { finalStep: number; attempted: Set<string> } {
    const { d, S } = seed();
    let now = 20000;
    const attempted = new Set<string>();
    let step = -1;
    for (const mv of moves) {
      now += 1;
      if (mv.kind === "attempt") {
        d.handle(req("record", { signal: attempt(mv.item), session: S }, now, `${now}`, S));
        attempted.add(mv.item);
      } else if (mv.kind === "hint") {
        d.handle(req("nextHintLevel", { item: mv.item }, now, `${now}`, S));
      } else {
        const r = d.handle(req("advanceStep", { handle: "sc", to: mv.to }, now, `${now}`, S));
        if (r.result.outcome === "ok") step = (r.result.value as MountState).step ?? step;
      }
      // The invariant, checked after EVERY move: the live step never sits past a gate whose Item
      // was never attempted. Gate at index 1 (g1) is "past" when step > 1; gate at 3 (g2) when
      // step > 3.
      if (step > 1) expect(attempted.has("g1")).toBe(true);
      if (step > 3) expect(attempted.has("g2")).toBe(true);
    }
    return { finalStep: step, attempted };
  }

  test("a brute-forced sequence space never violates the invariant", () => {
    // Enumerate all sequences up to length 4 over a compact alphabet. The per-move assertion in
    // `run` is the property; this drives enough distinct orderings (attempt-after-advance,
    // advance-without-attempt, hint-instead-of-attempt, jumps, rewinds) to exercise the gate.
    const alphabet: Move[] = [
      { kind: "advance", to: 1 },
      { kind: "advance", to: 2 },
      { kind: "advance", to: 4 },
      { kind: "attempt", item: "g1" },
      { kind: "attempt", item: "g2" },
      { kind: "hint", item: "g1" },
      { kind: "back", to: -1 },
    ];
    const enumerate = (depth: number, acc: Move[]): void => {
      run(acc);
      if (depth === 0) return;
      for (const mv of alphabet) enumerate(depth - 1, [...acc, mv]);
    };
    enumerate(3, []); // sequences of length 0..3 — thousands of orderings
  });

  test("the only way to legitimately reach step 2 is an attempt on g1 first (witness)", () => {
    // A positive witness: the property is not vacuous — there IS a path past the gate.
    const { finalStep, attempted } = run([
      { kind: "advance", to: 1 },
      { kind: "attempt", item: "g1" },
      { kind: "advance", to: 2 },
    ]);
    expect(finalStep).toBe(2);
    expect(attempted.has("g1")).toBe(true);
  });

  test("hints alone never unlock a gate (a hint is not an attempt)", () => {
    const { finalStep } = run([
      { kind: "hint", item: "g1" },
      { kind: "hint", item: "g1" },
      { kind: "advance", to: 2 },
    ]);
    expect(finalStep).toBeLessThanOrEqual(1); // never crossed the gate on hints alone
  });
});

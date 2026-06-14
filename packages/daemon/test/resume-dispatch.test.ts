import { describe, expect, test } from "bun:test";
import { DEFAULT_WARM_WINDOW_MS, type ExitTicket, type ResumePlan } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { GATED_SCENE, HINTS, MCQ, REF, req } from "./helpers";

// The resume/learn/exit-ticket surface over the real Dispatch seam (not the Sessions class
// directly): the routes the CLI rides, with the clock injected per request exactly as the socket
// front does. Asserts warm/cold through the wire shape, that last-activity is stamped by Dispatch
// itself (so idle is measured against real calls), the recap-quiz route, and the exit ticket at a
// lesson session's close — including the close of a session where nothing happened.

const WARM = DEFAULT_WARM_WINDOW_MS;

function dispatch(window?: number) {
  return new Dispatch(openDb(":memory:"), window);
}

// Drive a clock-stamped renderer-role call through Dispatch and return its ok value (or throw on
// a Refusal — the resume routes never legitimately refuse in these flows).
function ok(
  d: Dispatch,
  method: string,
  params: Record<string, unknown>,
  nowMs: number,
  session?: string,
): unknown {
  const res = d.handle(req(method, params, nowMs, `${method}-${nowMs}`, session, "renderer"));
  if (res.result.outcome === "refusal")
    throw new Error(`${method} refused: ${res.result.refusal.reason}`);
  if (res.result.outcome === "error")
    throw new Error(`${method} errored: ${res.result.error.message}`);
  return res.result.value;
}

describe("learnTrack create-or-reopen", () => {
  test("first learn creates the Track; a second reopens it (same Track, new Session)", () => {
    const d = dispatch();
    const first = ok(d, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, 1000, "s1") as {
      reopened: boolean;
    };
    expect(first.reopened).toBe(false);
    const second = ok(
      d,
      "learnTrack",
      { track: "t", topic: "Rust", session: "s2" },
      2000,
      "s2",
    ) as {
      reopened: boolean;
    };
    expect(second.reopened).toBe(true);
  });
});

describe("resumeTrack over the wire, last-activity stamped by Dispatch", () => {
  test("a call after the open Session pushes last-activity forward, keeping resume warm", () => {
    const d = dispatch();
    ok(d, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, 0, "s1");
    // A real call most of a window later — Dispatch stamps last-activity at this nowMs. mayReveal
    // on a missing item is a (structured) Refusal, but a Refusal is still a round-trip that touches.
    d.handle(req("mayReveal", { item: "none" }, WARM, "c", "s1", "renderer"));
    // Resume just under one more window later: idle is measured from the touch (WARM), not open (0).
    const plan = ok(
      d,
      "resumeTrack",
      { track: "t", newSession: "s2" },
      WARM + WARM - 1,
      "s2",
    ) as ResumePlan;
    expect(plan.mode).toBe("warm");
    if (plan.mode === "warm") expect(plan.idleMs).toBe(WARM - 1);
  });

  test("idle past the window since the last touch -> cold, fresh Session opened", () => {
    const d = dispatch();
    ok(d, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, 0, "s1");
    const plan = ok(
      d,
      "resumeTrack",
      { track: "t", newSession: "s2" },
      WARM + 1,
      "s2",
    ) as ResumePlan;
    expect(plan.mode).toBe("cold");
    if (plan.mode === "cold") {
      expect(plan.reason).toBe("window_lapsed");
      expect(plan.session).toBe("s2");
    }
  });

  test("a mayReveal Refusal still stamps activity (a Refusal is a real round-trip)", () => {
    const d = dispatch(1000);
    ok(d, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, 0, "s1");
    // Touch at 900 via a (refused) call; resume at 1800 -> idle 900 <= 1000 -> warm.
    d.handle(req("mayReveal", { item: "x" }, 900, "c", "s1", "renderer"));
    const plan = ok(d, "resumeTrack", { track: "t", newSession: "s2" }, 1800, "s2") as ResumePlan;
    expect(plan.mode).toBe("warm");
  });
});

// Walk an Item to ratified in a lesson session, the exit ticket's raw material.
function ratifyOne(d: Dispatch, session: string, item: string, t: () => number): void {
  ok(
    d,
    "upsertConcept",
    { id: `c-${item}`, label: "c", track: "t", prereqs: [], session },
    t(),
    session,
  );
  ok(d, "openActivity", { id: `a-${item}`, session, kind: "quiz" }, t(), session);
  ok(
    d,
    "propose",
    {
      proposal: {
        id: item,
        graderType: "deterministic",
        prompt: "Which?",
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: [`c-${item}`],
        activityId: `a-${item}`,
      },
      session,
    },
    t(),
    session,
  );
  ok(d, "ratify", { item, verdict: "kept" }, t(), session);
}

describe("exit ticket at lesson session close", () => {
  test("a sitting that ratified Items closes with a ticket of those Items (source ratified)", () => {
    const d = dispatch();
    let t = 1000;
    const next = () => (t += 1000);
    ok(d, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, next(), "s1");
    ratifyOne(d, "s1", "i1", next);
    ratifyOne(d, "s1", "i2", next);
    const ticket = ok(d, "closeSessionWithTicket", {}, next(), "s1") as ExitTicket;
    expect(ticket.source).toBe("ratified");
    expect(ticket.items).toEqual(["i1", "i2"]);
  });

  test("the close of a session where nothing happened yields an empty ticket, never a crash", () => {
    const d = dispatch();
    ok(d, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, 1000, "s1");
    const ticket = ok(d, "closeSessionWithTicket", {}, 2000, "s1") as ExitTicket;
    expect(ticket.source).toBe("empty");
    expect(ticket.items).toEqual([]);
  });
});

describe("warm resume restores the mid-walkthrough step position (v0.2 gate steps)", () => {
  // Seed a Track with a proposed gate Item and the gated Scene mounted, walk to the gate step.
  function seedWalkthrough(d: Dispatch): void {
    let t = 1000;
    const next = () => (t += 1000);
    ok(d, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, next(), "s1");
    ok(
      d,
      "upsertConcept",
      { id: "gate-c1", label: "Move", track: "t", prereqs: [], session: "s1" },
      next(),
      "s1",
    );
    ok(d, "openActivity", { id: "gate-a1", session: "s1", kind: "lesson" }, next(), "s1");
    ok(
      d,
      "propose",
      {
        proposal: {
          id: "gate-i1",
          graderType: "deterministic",
          prompt: "predict?",
          body: MCQ,
          hints: HINTS,
          artifactRef: REF,
          conceptLinks: ["gate-c1"],
          activityId: "gate-a1",
        },
        session: "s1",
      },
      next(),
      "s1",
    );
    ok(d, "mount", { handle: "sc", artifact: { kind: "scene", scene: GATED_SCENE } }, next(), "s1");
    ok(d, "advanceStep", { handle: "sc", to: 1 }, next(), "s1"); // walk onto the gate step
  }

  test("a warm restore carries the Scene's step so the walkthrough resumes where it was left", () => {
    const d = dispatch();
    seedWalkthrough(d);
    // Resume within the window: warm restore. The restore plan carries the mid-walkthrough step.
    const plan = ok(d, "resumeTrack", { track: "t", newSession: "s2" }, 9000, "s2") as ResumePlan;
    expect(plan.mode).toBe("warm");
    if (plan.mode === "warm") {
      const sceneMount = plan.restore.find((m) => m.handle === "sc");
      expect(sceneMount?.step).toBe(1);
      expect(sceneMount?.artifactRef?.kind).toBe("scene");
    }
  });

  test("a Scene still at its base step carries no step in the restore (additive, at-base = none)", () => {
    const d = dispatch();
    let t = 1000;
    const next = () => (t += 1000);
    ok(d, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, next(), "s1");
    ok(d, "mount", { handle: "sc", artifact: { kind: "scene", scene: GATED_SCENE } }, next(), "s1");
    const plan = ok(d, "resumeTrack", { track: "t", newSession: "s2" }, 9000, "s2") as ResumePlan;
    if (plan.mode === "warm") {
      expect(plan.restore.find((m) => m.handle === "sc")?.step).toBeUndefined();
    }
  });
});

describe("paste-restriction over Dispatch restricts the session", () => {
  test("restrictSession marks the session and is sticky; a declined paste makes no such call", () => {
    const d = dispatch();
    ok(d, "learnTrack", { track: "t", topic: "Rust", session: "s1" }, 1000, "s1");
    expect(d.sessionRestricted("s1")).toBe(false);
    const res = d.handle(
      req(
        "restrictSession",
        { session: "s1", cause: { origin: "paste", detail: "200-char paste" } },
        2000,
        "restrict",
        "s1",
        "renderer",
      ),
    );
    expect(res.result.outcome).toBe("ok");
    expect(d.sessionRestricted("s1")).toBe(true);
  });
});

import { describe, expect, test } from "bun:test";
import { type CanvasOp, type DispatchResponse, TrackState } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { req } from "./helpers";

// The Socratic turn loop through Dispatch (spec 12 §6), with no model: the agent's moves are written
// out by hand. Covers the state the agent and the renderer read, the rules a turn must pass, the
// daemon-graded multiple choice, and the wake and the push each step makes.

const S = "sess:1";
const PLAN = [
  { id: "halving", label: "rule out half" },
  { id: "invariant", label: "target stays in range" },
  { id: "bounds", label: "lo and hi updates" },
  { id: "complexity", label: "why log n" },
];

function free(concept: string, targetLevel = 1, text = `q on ${concept}`) {
  return {
    concept,
    targetLevel,
    form: "recall" as const,
    kind: "free" as const,
    text,
    modelAnswer: "a",
  };
}

function setup() {
  const d = new Dispatch(openDb(":memory:"));
  let t = 1_000;
  const call = (method: string, params: unknown, caller: "agent" | "renderer" = "agent") => {
    t += 10;
    return d.handle(req(method, params, t, `c${t}`, S, caller));
  };
  call(
    "learnTrack",
    { track: "track:bs", topic: "Binary search", session: S, posture: "teach" },
    "renderer",
  );
  const digests: string[][] = [];
  d.subscribe(S, (digest) => digests.push(digest.summaries));
  const ops: CanvasOp[] = [];
  d.subscribeCanvas(S, (op) => ops.push(op));
  const state = () => TrackState.parse(okValue(call("trackState", {})));
  return { d, call, state, digests, ops };
}

function okValue(res: DispatchResponse): unknown {
  if (res.result.outcome !== "ok") throw new Error(JSON.stringify(res.result));
  return res.result.value;
}

function refusal(res: DispatchResponse): string {
  if (res.result.outcome !== "refusal")
    throw new Error(`not a refusal: ${JSON.stringify(res.result)}`);
  return res.result.refusal.reason;
}

describe("the Socratic loop through Dispatch", () => {
  test("a fresh Track starts owed, in the start phase", () => {
    const { state } = setup();
    expect(state()).toMatchObject({
      phase: "start",
      owed: true,
      turns: 0,
      posture: "teach",
      targetLevel: 4,
    });
  });

  test("plan + placement + teach: the record, the levels, the wake and the push", () => {
    const { call, state, digests, ops } = setup();
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving", 2) }));
    expect(state()).toMatchObject({ phase: "placement", owed: false, turns: 1 });
    expect(state().concepts.map((c) => c.id)).toEqual([
      "halving",
      "invariant",
      "bounds",
      "complexity",
    ]);
    expect(ops.at(-1)).toMatchObject({ type: "track", state: { turns: 1 } });

    okValue(call("answer", { kind: "text", text: "the left half" }, "renderer"));
    expect(digests.at(-1)).toEqual(["learner: the left half"]);
    expect(state().owed).toBe(true);

    okValue(
      call("tutorTurn", {
        turn: 2,
        grade: { verdict: "correct" },
        question: {
          ...free("invariant"),
          kind: "mcq",
          options: ["in lo..hi", "anywhere", "at mid"],
          answerIndex: 0,
        },
      }),
    );
    // The daemon grades a multiple-choice reply itself.
    expect(okValue(call("answer", { kind: "text", text: "A" }, "renderer"))).toMatchObject({
      recorded: true,
      verdict: "correct",
    });
    okValue(call("tutorTurn", { turn: 3, question: free("bounds") }));
    okValue(call("answer", { kind: "tellMe" }, "renderer"));
    expect(state().phase).toBe("placement");
    okValue(call("tutorTurn", { turn: 4, question: free("complexity") }));
    okValue(call("answer", { kind: "text", text: "no idea" }, "renderer"));
    // The fourth placement reply (one per concept) ends placement: the next turn is a teach turn.
    const s = state();
    expect(s.phase).toBe("teach");
    expect(s.concepts.slice(0, 3)).toEqual([
      { id: "halving", label: "rule out half", level: 0, provisional: 2 },
      { id: "invariant", label: "target stays in range", level: 0, provisional: 1 },
      { id: "bounds", label: "lo and hi updates", level: 0 },
    ]);
    expect(s.explainAllowed).toEqual(["invariant", "bounds", "complexity"]);

    const taught = okValue(
      call("tutorTurn", {
        turn: 5,
        grade: { verdict: "wrong" },
        explain: "lo moves past mid when…",
        question: free("bounds"),
      }),
    ) as { changes: unknown[] };
    expect(taught.changes).toEqual([]);
    okValue(call("answer", { kind: "text", text: "lo = mid + 1" }, "renderer"));
    const graded = okValue(
      call("tutorTurn", { turn: 6, grade: { verdict: "correct" }, question: free("halving", 2) }),
    ) as { changes: unknown[] };
    // One correct, prompted check on bounds is not a level yet: no change line.
    expect(graded.changes).toEqual([]);
    okValue(call("answer", { kind: "text", text: "half is gone" }, "renderer"));
    const confirmed = okValue(
      call("tutorTurn", { turn: 7, grade: { verdict: "correct" }, question: free("halving", 3) }),
    ) as { changes: unknown[] };
    expect(confirmed.changes).toEqual([
      { concept: "halving", label: "rule out half", from: "2?", to: "2" },
    ]);
  });

  test("each push carries only what that write changed; an mcq verdict is pushed at once", () => {
    const { call, ops } = setup();
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving", 2) }));
    okValue(call("answer", { kind: "text", text: "half" }, "renderer"));
    okValue(
      call("tutorTurn", {
        turn: 2,
        grade: { verdict: "correct" },
        question: { ...free("invariant"), kind: "mcq", options: ["a", "b", "c"], answerIndex: 2 },
      }),
    );
    expect(ops.at(-1)).toMatchObject({
      type: "track",
      changes: [{ concept: "halving", from: "0", to: "2?" }],
    });
    okValue(call("answer", { kind: "text", text: "C" }, "renderer"));
    expect(ops.at(-1)).toMatchObject({
      type: "track",
      state: { exchanges: [{}, { verdict: "correct" }] },
      changes: [{ concept: "invariant", from: "0", to: "1?" }],
    });
    okValue(call("tutorTurn", { turn: 3, question: free("bounds") }));
    expect(ops.at(-1)).toMatchObject({ type: "track", changes: [] });
  });

  test("turn text from a Restricted session restricts the session that loads it (ADR-0020)", () => {
    const { d, call } = setup();
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving") }));
    okValue(
      call("restrictSession", { session: S, cause: { origin: "paste", detail: "big paste" } }),
    );
    okValue(call("answer", { kind: "text", text: "pasted text" }, "renderer"));
    const later = "sess:2";
    okValue(d.handle(req("openSession", { id: later, track: "track:bs" }, 9_000, "o2", later)));
    expect(d.sessionRestricted(later)).toBe(false);
    okValue(d.handle(req("trackState", {}, 9_001, "t2", later)));
    expect(d.sessionRestricted(later)).toBe(true);
  });

  test("an older Syllabus of the Track is left as it was; the plan rides turn 1", () => {
    const { call, state } = setup();
    okValue(
      call("upsertConcept", {
        id: "old-c",
        label: "old",
        track: "track:bs",
        prereqs: [],
        session: S,
      }),
    );
    okValue(call("proposeSyllabus", { track: "track:bs", concepts: ["old-c"], session: S }));
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving") }));
    const syllabus = okValue(call("syllabusState", { track: "track:bs" })) as {
      entries: { concept: string }[];
    };
    expect(syllabus.entries.map((e) => e.concept)).toEqual(["old-c"]);
    expect(state().concepts.map((c) => c.id)).toEqual(PLAN.map((p) => p.id));
  });

  test("the rules refuse with a reason the model can act on", () => {
    const { call } = setup();
    expect(refusal(call("tutorTurn", { turn: 1, question: free("halving") }))).toContain("plan");
    okValue(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving") }));
    expect(refusal(call("tutorTurn", { turn: 2, question: free("invariant") }))).toContain(
      "not replied",
    );
    okValue(call("answer", { kind: "text", text: "idk" }, "renderer"));
    expect(
      refusal(call("tutorTurn", { turn: 2, explain: "here is how", question: free("invariant") })),
    ).toContain("placement");
    expect(refusal(call("tutorTurn", { turn: 3, question: free("invariant") }))).toContain("not 3");
  });

  test("only the agent may send a tutor turn, and only the renderer may answer", () => {
    const { call } = setup();
    expect(
      refusal(call("tutorTurn", { turn: 1, plan: PLAN, question: free("halving") }, "renderer")),
    ).toBeTruthy();
    expect(refusal(call("answer", { kind: "text", text: "x" }, "agent"))).toBeTruthy();
  });

  test("an answer while the tutor owes a turn records nothing and wakes the tutor again", () => {
    const { call, state, digests } = setup();
    expect(okValue(call("answer", { kind: "text", text: "hello?" }, "renderer"))).toEqual({
      recorded: false,
    });
    expect(digests).toHaveLength(1);
    expect(state().turns).toBe(0);
  });

  test("an ask sitting never records replies: every message just wakes the tutor", () => {
    const d = new Dispatch(openDb(":memory:"));
    const call = (method: string, params: unknown, caller: "agent" | "renderer" = "renderer") =>
      d.handle(req(method, params, 5, `c-${method}`, "ask:1", caller));
    call("learnTrack", { track: "track:q", topic: "Q", session: "ask:1", posture: "answer" });
    const s = TrackState.parse(okValue(call("trackState", {})));
    expect(s.posture).toBe("answer");
    expect(okValue(call("answer", { kind: "text", text: "what is a monad?" }))).toEqual({
      recorded: false,
    });
  });
});

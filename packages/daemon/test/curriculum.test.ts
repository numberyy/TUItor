import { describe, expect, test } from "bun:test";
import { type Digest, SkillMap, TrackExport, TrackState } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { freeQuestion, PLAN, req } from "./helpers";

function mk() {
  const db = openDb(":memory:");
  const digests: Digest[] = [];
  const d = new Dispatch(db);
  return { db, d, digests };
}

function mcq(concept: string, targetLevel = 1, form: "recall" | "apply" | "connect" = "recall") {
  return {
    concept,
    targetLevel,
    form,
    kind: "mcq" as const,
    text: `q on ${concept} @L${targetLevel}`,
    options: ["right", "wrong", "nope"],
    answerIndex: 0,
    modelAnswer: "right",
  };
}

// Drive a track through placement (4 concepts) into the `teach` phase with an open question.
function teachTrack(targetLevel = 4) {
  const { db, d, digests } = mk();
  const S = "s1";
  let t = 1_000;
  let id = 0;
  const call = (
    method: string,
    params: unknown,
    caller: "agent" | "renderer" = "agent",
    session = S,
  ) => {
    t += 10;
    id += 1;
    return d.handle(req(method, params, t, `c${id}`, session, caller));
  };

  call(
    "learnTrack",
    { track: "track:bs", topic: "Binary search", session: S, targetLevel },
    "renderer",
  );
  d.subscribe(S, (dig) => digests.push(dig));
  // Placement: 4 questions, all answered wrong so every concept starts at level 0.
  for (let i = 0; i < PLAN.length; i++) {
    const c = PLAN[i];
    if (!c) continue;
    call("tutorTurn", {
      turn: i + 1,
      ...(i === 0 ? { plan: PLAN } : {}),
      question: mcq(c.id, 1),
    });
    call("answer", { kind: "text", text: "B", turn: i + 1 }, "renderer");
  }
  // Open first teach question on `halving`.
  call("tutorTurn", { turn: PLAN.length + 1, question: mcq("halving", 1) });
  return { db, d, digests, S, call };
}

// Drive a track all the way to `final` or `done` at targetLevel = 1 (needs 2 correct checks per
// concept, ≥1 unprompted, then final test = plan.length + 1 correct answers).
function reachPhase(target: "final" | "done") {
  const { db, d, S, call } = teachTrack(1);
  let turn = PLAN.length + 1;
  // Already have turn 5 open on `halving` @L1. Answer it right, then give every concept 2 unprompted
  // right answers at L1 so every concept reaches level 1 -> enters `final`. When the app opens an
  // automatic spaced-repetition re-test (RETEST_EVERY = 5), answer it too before asking the next turn.
  const answerOpen = () => {
    const st = TrackState.parse(
      (call("trackState", {}).result as { outcome: "ok"; value: unknown }).value,
    );
    const open = st.exchanges.at(-1);
    if (open && !open.reply) {
      const ans = call("answer", { kind: "text", text: "A", turn: open.turn }, "renderer");
      expect(ans.result.outcome).toBe("ok");
      turn = Math.max(turn, open.turn);
      return true;
    }
    return false;
  };
  answerOpen();
  const need = ["halving", "invariant", "invariant", "bounds", "bounds", "sum", "sum"];
  for (const concept of need) {
    while (answerOpen()) {}
    const stNow = TrackState.parse(
      (call("trackState", {}).result as { outcome: "ok"; value: unknown }).value,
    );
    turn = stNow.turns + 1;
    const tr = call("tutorTurn", { turn, question: mcq(concept, 1) });
    expect(tr.result.outcome).toBe("ok");
    const ans = call("answer", { kind: "text", text: "A", turn }, "renderer");
    expect(ans.result.outcome).toBe("ok");
  }
  while (answerOpen()) {}
  const stFinal = TrackState.parse(
    (call("trackState", {}).result as { outcome: "ok"; value: unknown }).value,
  );
  expect(stFinal.phase).toBe("final");
  if (target === "final") return { db, d, S, call, turn: stFinal.turns };

  // Complete the final test: one per concept + one integrative `connect` question.
  turn = stFinal.turns;
  for (const c of PLAN) {
    turn += 1;
    const tr = call("tutorTurn", { turn, question: mcq(c.id, 1) });
    expect(tr.result.outcome).toBe("ok");
    call("answer", { kind: "text", text: "A", turn }, "renderer");
  }
  turn += 1;
  const last = call("tutorTurn", { turn, question: mcq("halving", 1, "connect") });
  expect(last.result.outcome).toBe("ok");
  call("answer", { kind: "text", text: "A", turn }, "renderer");
  const stDone = TrackState.parse(
    (call("trackState", {}).result as { outcome: "ok"; value: unknown }).value,
  );
  expect(stDone.phase).toBe("done");
  return { db, d, S, call, turn: stDone.turns };
}

describe("--focus and setFocus concept resolution", () => {
  test("learnTrack --focus on a new course refuses cleanly without creating an empty Track", () => {
    const { d } = mk();
    const res = d.handle(
      req(
        "learnTrack",
        {
          track: "track:new",
          topic: "Heaps",
          session: "s-new",
          focusConcept: "Insert a key",
        },
        1000,
        "1",
        "s-new",
        "renderer",
      ),
    );
    expect(res.result.outcome).toBe("refusal");
    if (res.result.outcome === "refusal") {
      expect(res.result.refusal.reason).toContain("new course before it has a plan");
    }
    const tracks = d.handle(req("tracks", {}, 1001, "2"));
    expect(tracks.result.outcome).toBe("ok");
    if (tracks.result.outcome === "ok") {
      expect(tracks.result.value).toEqual([]);
    }
  });

  test("learnTrack --focus with a human label resolves to canonical ConceptKey so TrackState.parse passes", () => {
    const { d, call } = teachTrack();
    // Re-open the existing track using a capitalized label ("Target stays in range") rather than id.
    const res = call(
      "learnTrack",
      {
        track: "track:bs",
        topic: "Binary search",
        session: "s2",
        focusConcept: "Target stays in range",
      },
      "renderer",
      "s2",
    );
    expect(res.result.outcome).toBe("ok");

    const stateRes = d.handle(req("trackState", {}, 2000, "st", "s2"));
    expect(stateRes.result.outcome).toBe("ok");
    if (stateRes.result.outcome === "ok") {
      const parsed = TrackState.parse(stateRes.result.value);
      expect(parsed.focusConcept).toBe("invariant");
    }

    const mapRes = d.handle(req("skillMap", { track: "track:bs" }, 2001, "mp", "s2", "renderer"));
    expect(mapRes.result.outcome).toBe("ok");
    if (mapRes.result.outcome === "ok") {
      const parsed = SkillMap.parse(mapRes.result.value);
      expect(parsed.focusConcept).toBe("invariant");
    }
  });

  test("setFocus resolves ids and labels, rejects unknown concepts, and clears with null", () => {
    const { call } = teachTrack();
    const okLabel = call("setFocus", { concept: "Lo and hi updates" }, "renderer");
    expect(okLabel.result.outcome).toBe("ok");
    if (okLabel.result.outcome === "ok") {
      expect(okLabel.result.value).toEqual({ focusConcept: "bounds" });
    }

    const bad = call("setFocus", { concept: "nonexistent" }, "renderer");
    expect(bad.result.outcome).toBe("refusal");

    const cleared = call("setFocus", { concept: null }, "renderer");
    expect(cleared.result.outcome).toBe("ok");
    if (cleared.result.outcome === "ok") {
      expect(cleared.result.value).toEqual({ focusConcept: null });
    }
  });
});

describe("updatePlan bounds and final/done protection", () => {
  test("adds and removes concepts within 4..10 during teach and clears focus when focused concept is dropped", () => {
    const { call } = teachTrack();
    // Cannot drop below 4.
    const tooFew = call("updatePlan", { remove: "sum" }, "renderer");
    expect(tooFew.result.outcome).toBe("refusal");

    // Add a 5th concept, focus it, then drop it -> focus clears cleanly.
    const added = call(
      "updatePlan",
      { add: { id: "overflow", label: "midpoint overflow" } },
      "renderer",
    );
    expect(added.result.outcome).toBe("ok");
    call("setFocus", { concept: "overflow" }, "renderer");

    const dropped = call("updatePlan", { remove: "overflow" }, "renderer");
    expect(dropped.result.outcome).toBe("ok");

    const mapRes = call("skillMap", { track: "track:bs" }, "renderer");
    expect(mapRes.result.outcome).toBe("ok");
    if (mapRes.result.outcome === "ok") {
      const map = SkillMap.parse(mapRes.result.value);
      expect(map.concepts.map((c) => c.id)).toEqual(PLAN.map((p) => p.id));
      expect(map.focusConcept).toBeUndefined();
    }
  });

  test("refuses editing the plan during the final test", () => {
    const { call } = reachPhase("final");
    const addRes = call("updatePlan", { add: { id: "extra", label: "extra concept" } }, "renderer");
    expect(addRes.result.outcome).toBe("refusal");
    if (addRes.result.outcome === "refusal") {
      expect(addRes.result.refusal.reason).toContain("final test");
    }
  });

  test("refuses dropping or adding a concept on a finished course so it stays done", () => {
    const { call } = reachPhase("done");
    // Even if we try to add or remove on a finished course, both are refused and phase stays done.
    const addRes = call("updatePlan", { add: { id: "extra", label: "extra concept" } }, "renderer");
    expect(addRes.result.outcome).toBe("refusal");
    if (addRes.result.outcome === "refusal") {
      expect(addRes.result.refusal.reason).toContain("finished course");
    }
    const rmRes = call("updatePlan", { remove: "sum" }, "renderer");
    expect(rmRes.result.outcome).toBe("refusal");

    const st = TrackState.parse(
      (call("trackState", {}).result as { outcome: "ok"; value: unknown }).value,
    );
    expect(st.phase).toBe("done");
  });
});

describe("sideQuestion prompted tracking and phase guards", () => {
  test("asking a ? side question marks the turn prompted so two prompted right answers never raise level or mint cards", () => {
    const { call, digests } = teachTrack(1);
    // Turn 5 is open on `halving` @L1. Ask a `?` side question with a draft.
    const side1 = call(
      "sideQuestion",
      { question: "what does midpoint mean?", draft: "// wip" },
      "renderer",
    );
    expect(side1.result.outcome).toBe("ok");
    expect(digests.at(-1)).toMatchObject({
      mode: "side",
      text: "what does midpoint mean?",
      draft: "// wip",
    });

    // Answer turn 5 right -> prompted!
    call("answer", { kind: "text", text: "A", turn: 5 }, "renderer");

    // Ask turn 6 on `halving` @L1, ask another `?` side question, then answer right -> ALSO prompted!
    call("tutorTurn", { turn: 6, question: mcq("halving", 1) });
    const side2 = call("sideQuestion", { question: "still checking syntax" }, "renderer");
    expect(side2.result.outcome).toBe("ok");
    call("answer", { kind: "text", text: "A", turn: 6 }, "renderer");

    // Even with 2 correct checks on `halving` @L1, BOTH were prompted by `?`, so level MUST remain 0
    // (ruleLevel requires ≥1 unprompted check) and NO card was minted!
    const stPrompted = TrackState.parse(
      (call("trackState", {}).result as { outcome: "ok"; value: unknown }).value,
    );
    expect(stPrompted.concepts.find((c) => c.id === "halving")?.level).toBe(0);

    // One unprompted right answer on turn 7 now raises `halving` to level 1!
    call("tutorTurn", { turn: 7, question: mcq("halving", 1) });
    call("answer", { kind: "text", text: "A", turn: 7 }, "renderer");
    const stUnprompted = TrackState.parse(
      (call("trackState", {}).result as { outcome: "ok"; value: unknown }).value,
    );
    expect(stUnprompted.concepts.find((c) => c.id === "halving")?.level).toBe(1);
  });

  test("sideQuestion is refused during placement, final test, or when no question is open", () => {
    // Placement phase: refused
    const { d } = mk();
    d.handle(
      req(
        "learnTrack",
        { track: "track:p", topic: "T", session: "sp" },
        100,
        "1",
        "sp",
        "renderer",
      ),
    );
    d.handle(
      req("tutorTurn", { turn: 1, plan: PLAN, question: freeQuestion("halving") }, 101, "2", "sp"),
    );
    const inPlacement = d.handle(
      req("sideQuestion", { question: "hint?" }, 102, "3", "sp", "renderer"),
    );
    expect(inPlacement.result.outcome).toBe("refusal");
    if (inPlacement.result.outcome === "refusal") {
      expect(inPlacement.result.refusal.reason).toContain("placement");
    }

    // Teach phase after answering (no open question): refused
    const { call } = teachTrack();
    call("answer", { kind: "text", text: "A", turn: 5 }, "renderer");
    const noOpen = call("sideQuestion", { question: "hint?" }, "renderer");
    expect(noOpen.result.outcome).toBe("refusal");
    if (noOpen.result.outcome === "refusal") {
      expect(noOpen.result.refusal.reason).toContain("wait for the next question");
    }

    // Final test phase: refused
    const fin = reachPhase("final");
    fin.call("tutorTurn", { turn: fin.turn + 1, question: mcq("halving", 1) });
    const inFinal = fin.call("sideQuestion", { question: "hint?" }, "renderer");
    expect(inFinal.result.outcome).toBe("refusal");
    if (inFinal.result.outcome === "refusal") {
      expect(inFinal.result.refusal.reason).toContain("final");
    }
  });
});

describe("exportTrack", () => {
  test("exports skill map and graded Q&A cards offline", () => {
    const { call } = teachTrack();
    call("answer", { kind: "text", text: "A", turn: 5 }, "renderer");
    const res = call("exportTrack", { track: "track:bs" }, "renderer");
    expect(res.result.outcome).toBe("ok");
    if (res.result.outcome === "ok") {
      const exported = TrackExport.parse(res.result.value);
      expect(exported.topic).toBe("Binary search");
      expect(exported.concepts).toHaveLength(4);
      expect(exported.cards).toHaveLength(5);
      expect(exported.cards.at(-1)?.verdict).toBe("correct");
    }
  });
});

import { describe, expect, test } from "bun:test";
import type { ArtifactRef, Item, ItemBody, Signal } from "@tuitor/schemas";
import { type ItemProposal, openDb, Registrar } from "../src/index";

// Record-shaped struggle (v0.2; doc 6 §4) + the doc-8 honesty invariant (struggle NEVER touches
// FSRS) + the misconception-vocabulary gate. Record-shaped struggle is derived read-only from the
// existing tables (item_attempts, grade_reports, hint_state); composing it can never move a grade.

const HINTS: Item["hints"] = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];
const MCQ: ItemBody = { format: "mcq", options: ["a", "b"], answerIndex: 0 };
const REF: ArtifactRef = { artifact: "prefab", name: "quiz", props: {} };

function mkClock(start = 1_000_000) {
  let t = start;
  const clock = () => t;
  clock.advance = (ms: number) => {
    t += ms;
  };
  return clock;
}

function setup() {
  const clock = mkClock();
  const reg = new Registrar(openDb(":memory:"), clock);
  reg.openTrack("trk", "Rust", "sess", false);
  reg.openSession("sess", "trk", false);
  reg.upsertConcept("c1", "Borrowing", "trk", [], "sess", false);
  reg.openActivity("a1", "sess", "quiz");
  return { clock, reg };
}

function proposeItem(reg: Registrar, id: string, extra?: Partial<ItemProposal>) {
  const p: ItemProposal = {
    id,
    graderType: "deterministic",
    prompt: "Which?",
    body: MCQ,
    hints: HINTS,
    artifactRef: REF,
    conceptLinks: ["c1"],
    activityId: "a1",
    ...extra,
  };
  return reg.propose(p, "sess", false);
}

function attempt(item: string, correct: boolean, hintsUsed = 0): Signal {
  return {
    kind: "attempted",
    item,
    activity: "a1",
    response: correct ? "a" : "b",
    outcome: { adapter: "deterministic", correct },
    hintsUsed,
    context: "lesson",
  };
}

describe("struggleSnapshot — record-shaped struggle from existing tables", () => {
  test("wrong-streak is the run of consecutive wrong attempts, newest first", () => {
    const { reg, clock } = setup();
    proposeItem(reg, "i1");
    reg.record(attempt("i1", false), "sess");
    clock.advance(1000);
    reg.record(attempt("i1", false), "sess");
    const snap = reg.struggleSnapshot("sess");
    expect(snap.wrongStreaks).toEqual([{ item: "i1", streak: 2 }]);
  });

  test("a correct attempt ends the wrong-streak (the newest correct caps it at 0)", () => {
    const { reg, clock } = setup();
    proposeItem(reg, "i1");
    reg.record(attempt("i1", false), "sess");
    clock.advance(1000);
    reg.record(attempt("i1", true), "sess"); // newest is correct
    expect(reg.struggleSnapshot("sess").wrongStreaks).toEqual([]);
  });

  test("hint depth reflects the max hint level delivered", () => {
    const { reg } = setup();
    proposeItem(reg, "i1");
    reg.record(attempt("i1", false), "sess");
    reg.nextHintLevel("i1"); // level 1
    reg.nextHintLevel("i1"); // level 2
    expect(reg.struggleSnapshot("sess").hintDepth).toEqual([{ item: "i1", maxLevel: 2 }]);
  });

  test("immediate-reveal rate is learner reveals over attempts", () => {
    const { reg, clock } = setup();
    proposeItem(reg, "i1");
    reg.record(attempt("i1", false), "sess"); // 1 attempt
    clock.advance(1000);
    reg.record({ kind: "revealed", item: "i1", learnerInitiated: true }, "sess"); // 1 reveal
    expect(reg.struggleSnapshot("sess").immediateRevealRate).toBe(1); // 1 reveal / 1 attempt
  });

  test("no attempts at all -> rate is undefined (0/0 is not 0)", () => {
    const { reg } = setup();
    proposeItem(reg, "i1");
    const snap = reg.struggleSnapshot("sess");
    expect(snap.immediateRevealRate).toBeUndefined();
    expect(snap.wrongStreaks).toEqual([]);
    expect(snap.hintDepth).toEqual([]);
  });
});

describe("doc-8 honesty: struggle NEVER touches FSRS", () => {
  test("a struggled-seeded Item schedules with FSRS init byte-identical to a normal one", () => {
    const { reg } = setup();
    proposeItem(reg, "normal");
    proposeItem(reg, "struggled", {
      difficultyEstimate: "struggled",
      suggestedMisconceptions: [],
    });
    reg.ratify("normal", "kept");
    reg.ratify("struggled", "kept");
    const a = reg.schedule("normal");
    const b = reg.schedule("struggled");
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      // The struggle metadata rides the Item content but the FSRS state is the default new-card
      // state — identical between the two (same clock, same newCardState). Difficulty, stability,
      // reps, lapses, state all match: the estimate never seeded FSRS.
      expect(b.value.fsrs).toEqual(a.value.fsrs);
      // And the metadata really did persist as curriculum metadata (it is on the Item, not FSRS).
      expect(b.value.difficultyEstimate).toBe("struggled");
      expect(a.value.difficultyEstimate).toBeUndefined();
    }
  });
});

describe("struggle metadata is stored as curriculum metadata on the Item", () => {
  test("difficultyEstimate + suggestedMisconceptions persist through propose -> itemState", () => {
    const { reg } = setup();
    reg.mintMisconception("trk", "borrow_vs_move", "conflated borrow and move", "sess", false);
    const r = proposeItem(reg, "i1", {
      difficultyEstimate: "struggled",
      suggestedMisconceptions: ["borrow_vs_move"],
    });
    expect(r.ok).toBe(true);
    const stored = reg.itemState("i1");
    expect(stored?.difficultyEstimate).toBe("struggled");
    expect(stored?.suggestedMisconceptions).toEqual(["borrow_vs_move"]);
  });
});

describe("misconception vocabulary helpers", () => {
  test("misconceptionExists is false until minted, true after", () => {
    const { reg } = setup();
    expect(reg.misconceptionExists("trk", "borrow_vs_move")).toBe(false);
    reg.mintMisconception("trk", "borrow_vs_move", "desc", "sess", false);
    expect(reg.misconceptionExists("trk", "borrow_vs_move")).toBe(true);
  });

  test("trackOfConcept resolves the Track for the propose-seam validation", () => {
    const { reg } = setup();
    expect(reg.trackOfConcept("c1")).toBe("trk");
    expect(reg.trackOfConcept("nope")).toBeNull();
  });
});

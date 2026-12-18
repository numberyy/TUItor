import { expect, test } from "bun:test";
import type { TrackState } from "@tuitor/schemas";
import { stateBlock } from "../src/turn-prompt";

// The per-turn state block the model reads: the final test's progress, the re-test and review tags on
// the record, and the one turn that may leave its question out.

const question = (concept: string) => ({
  concept,
  targetLevel: 4,
  form: "recall" as const,
  kind: "free" as const,
  text: `q on ${concept}`,
  modelAnswer: "a",
});

const FINAL: TrackState = {
  track: "track:bs",
  topic: "Binary search",
  posture: "teach",
  targetLevel: 4,
  phase: "final",
  placement: { asked: 4, length: 4 },
  final: { asked: 4, length: 5, left: [] },
  concepts: [{ id: "halving", label: "rule out half", level: 4 }],
  explainAllowed: [],
  turns: 12,
  owed: true,
  endsIfCorrect: false,
  weakest: [],
  exchanges: [
    { turn: 10, phase: "teach", retestOf: 3, question: question("halving"), verdict: "correct" },
    { turn: 11, phase: "review", retestOf: 2, question: question("halving"), verdict: "wrong" },
    { turn: 12, phase: "final", question: question("halving"), reply: { kind: "text", text: "x" } },
  ],
};

test("the final test's progress, and the rows the app asked again", () => {
  const block = stateBlock(FINAL);
  expect(block).toContain(
    "Phase: final (4 of 5 final-test questions asked; not yet asked: none (ask the integrative question))",
  );
  expect(block).toContain("#10 [teach, re-test] free on halving");
  expect(block).toContain("#11 [review] free on halving");
  expect(block).not.toContain("course is complete");
});

test("the last answer of the final test: a correct grade alone completes the course", () => {
  expect(stateBlock({ ...FINAL, endsIfCorrect: true })).toContain(
    "If you grade it correct, the course is complete: send only the grade, with no question.",
  );
});

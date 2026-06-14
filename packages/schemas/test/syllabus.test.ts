import { describe, expect, test } from "bun:test";
import {
  ProgressSyllabusParams,
  ProposeSyllabusParams,
  RatifySyllabusParams,
  SyllabusStatus,
} from "@tuitor/schemas";

// Syllabus request-schema depth (audit P0-3). The three params schemas are lifted from the daemon's
// inline route shapes so the agent tool binds to one shared source. `status` is tightened to the
// SyllabusProgressed signal's vocabulary; the propose/ratify shapes mirror their routes verbatim.

describe("ProposeSyllabusParams — the agent's proposed plan", () => {
  test("an ordered Concept list with its birth session parses", () => {
    const p = { track: "t1", concepts: ["c1", "c2", "c3"], session: "s1" };
    expect(ProposeSyllabusParams.parse(p)).toEqual(p);
  });

  test("a proposal missing its session is refused", () => {
    expect(ProposeSyllabusParams.safeParse({ track: "t1", concepts: ["c1"] }).success).toBe(false);
  });
});

describe("RatifySyllabusParams — the learner's consent", () => {
  test("the approved Concept ids in their kept order parse", () => {
    const p = { track: "t1", approved: ["c2", "c1"] };
    expect(RatifySyllabusParams.parse(p)).toEqual(p);
  });
});

describe("ProgressSyllabusParams — one Concept's position in the arc", () => {
  for (const status of ["untouched", "in_progress", "done"] as const) {
    test(`status ${status} parses`, () => {
      expect(ProgressSyllabusParams.parse({ track: "t1", concept: "c1", status })).toEqual({
        track: "t1",
        concept: "c1",
        status,
      });
    });
  }

  test("a free-form status outside the vocabulary is refused", () => {
    expect(
      ProgressSyllabusParams.safeParse({ track: "t1", concept: "c1", status: "started" }).success,
    ).toBe(false);
    expect(SyllabusStatus.options).toEqual(["untouched", "in_progress", "done"]);
  });
});

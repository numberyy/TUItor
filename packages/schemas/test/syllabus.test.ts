import { describe, expect, test } from "bun:test";
import {
  ProgressSyllabusParams,
  ProposeSyllabusParams,
  RatifySyllabusParams,
  ScaffoldLevel,
  ScaffoldState,
  SyllabusState,
  SyllabusStatus,
  TrackHandle,
} from "@tuitor/schemas";

// Syllabus request-schema depth (audit P0-3). The three params schemas are lifted from the daemon's
// inline route shapes so the agent tool binds to one shared source. `status` is tightened to the
// SyllabusProgressed signal's vocabulary; the propose/ratify shapes mirror their routes verbatim.
// `track` is now the branded TrackHandle (bug H2) — at the wire a non-empty string, branded so a raw
// prose `track` cannot reach a curriculum route untyped; the expected values brand it the same way.
const handle = (s: string): TrackHandle => TrackHandle.parse(s);

describe("ProposeSyllabusParams — the agent's proposed plan", () => {
  test("an ordered Concept list with its birth session parses", () => {
    const p = { track: handle("t1"), concepts: ["c1", "c2", "c3"], session: "s1" };
    expect(ProposeSyllabusParams.parse(p)).toEqual(p);
  });

  test("a proposal missing its session is refused", () => {
    expect(ProposeSyllabusParams.safeParse({ track: "t1", concepts: ["c1"] }).success).toBe(false);
  });

  test("an empty track (no handle) is refused (TrackHandle requires min 1)", () => {
    expect(
      ProposeSyllabusParams.safeParse({ track: "", concepts: ["c1"], session: "s1" }).success,
    ).toBe(false);
  });
});

describe("RatifySyllabusParams — the learner's consent", () => {
  test("the approved Concept ids in their kept order parse", () => {
    const p = { track: handle("t1"), approved: ["c2", "c1"] };
    expect(RatifySyllabusParams.parse(p)).toEqual(p);
  });
});

describe("ProgressSyllabusParams — one Concept's position in the arc", () => {
  for (const status of ["untouched", "in_progress", "done"] as const) {
    test(`status ${status} parses`, () => {
      expect(ProgressSyllabusParams.parse({ track: handle("t1"), concept: "c1", status })).toEqual({
        track: handle("t1"),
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

// S2 keep-teaching + fade response shapes — the read contracts the agent (and the OverviewMap prefab)
// bind to. SyllabusState carries the ordered arc + the resolved cursor; ScaffoldState the named fade
// level + the mastery it came from.
describe("SyllabusState — the authoritative plan + cursor", () => {
  test("an ordered arc with a null cursor parses (a fully-done or empty plan)", () => {
    const s = {
      track: handle("t1"),
      entries: [
        { concept: "c1", label: "Limits", position: 0, status: "done" as const, ratified: true },
      ],
      current: null,
      done: 1,
      total: 1,
    };
    expect(SyllabusState.parse(s)).toEqual(s);
  });

  test("a stray geometry/extra key is refused (strict)", () => {
    expect(
      SyllabusState.safeParse({
        track: "t1",
        entries: [],
        current: null,
        done: 0,
        total: 0,
        x: 1,
      }).success,
    ).toBe(false);
  });
});

describe("ScaffoldState / ScaffoldLevel — the fade vocabulary", () => {
  test("the three levels are exactly full-worked|faded|bare", () => {
    expect(ScaffoldLevel.options).toEqual(["full-worked", "faded", "bare"]);
  });

  test("a level + its mastery parses; mastery is optional (never-seen Concept)", () => {
    expect(ScaffoldState.parse({ concept: "c1", level: "faded", mastery: 0.6 })).toEqual({
      concept: "c1",
      level: "faded",
      mastery: 0.6,
    });
    expect(ScaffoldState.parse({ concept: "c1", level: "full-worked" })).toEqual({
      concept: "c1",
      level: "full-worked",
    });
  });
});

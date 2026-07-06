import { describe, expect, test } from "bun:test";
import type { DispatchResponse } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { scaffoldLevel } from "../src/registrar";
import { HINTS, MCQ, REF, req } from "./helpers";

// S2 — keep-teaching (syllabusState) + fade (scaffold). The agent reads its AUTHORITATIVE plan +
// position each turn so a topic-sized curriculum survives a context fold (bug H1's churn was the agent
// forgetting its plan), and reads the server-side scaffolding level so the fade tracks real FSRS
// mastery, not a per-prompt guess.

function seed() {
  const d = new Dispatch(openDb(":memory:"));
  const S = "keep";
  let t = 1000;
  const call = (m: string, p: unknown, caller: "agent" | "renderer" = "agent") =>
    d.handle(req(m, p, t++, `c${t}`, S, caller));
  call("openTrack", { id: "trk", topic: "Calculus", session: S });
  call("openSession", { id: S, track: "trk" });
  for (const [id, label] of [
    ["c1", "Limits"],
    ["c2", "Derivatives"],
    ["c3", "Integrals"],
  ])
    call("upsertConcept", { id, label, track: "trk", prereqs: [], session: S });
  // Mint one Item on `concept` and record a graded attempt on it, so progressSyllabus may mark the
  // Concept done (mint-before-done, ADR-0005) — the honest CHECKPOINT the arc requires anyway.
  const attemptOn = (concept: string, item: string, activity: string) => {
    call("openActivity", { id: activity, session: S, kind: "quiz" });
    call("propose", {
      session: S,
      proposal: {
        id: item,
        graderType: "deterministic",
        prompt: "Which?",
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: [concept],
        activityId: activity,
      },
    });
    call("record", {
      session: S,
      signal: {
        kind: "attempted",
        item,
        activity,
        response: "a",
        outcome: { adapter: "deterministic", correct: true },
        hintsUsed: 0,
        context: "lesson",
      },
    });
  };
  return { d, S, call, attemptOn };
}

function value(r: DispatchResponse): unknown {
  expect(r.result.outcome).toBe("ok");
  return r.result.outcome === "ok" ? r.result.value : null;
}

describe("scaffoldLevel — fade is monotone in mastery (expertise reversal)", () => {
  test("undefined / cold floors to full-worked", () => {
    expect(scaffoldLevel(undefined)).toBe("full-worked");
    expect(scaffoldLevel(0)).toBe("full-worked");
    expect(scaffoldLevel(0.39)).toBe("full-worked");
  });
  test("the mid band is faded, the top band is bare", () => {
    expect(scaffoldLevel(0.4)).toBe("faded");
    expect(scaffoldLevel(0.74)).toBe("faded");
    expect(scaffoldLevel(0.75)).toBe("bare");
    expect(scaffoldLevel(1)).toBe("bare");
  });
});

describe("scaffold route — never-seen Concept reads full-worked with undefined mastery", () => {
  test("a Concept with no attempts floors to full-worked", () => {
    const { call } = seed();
    const v = value(call("scaffold", { concept: "c1" })) as {
      concept: string;
      level: string;
      mastery?: number;
    };
    expect(v.concept).toBe("c1");
    expect(v.level).toBe("full-worked");
    expect(v.mastery).toBeUndefined();
  });
});

describe("syllabusState — the authoritative plan + cursor the agent reads each turn", () => {
  test("an empty arc reads no entries, null current, 0/0", () => {
    const { call } = seed();
    const v = value(call("syllabusState", { track: "trk" })) as {
      entries: unknown[];
      current: string | null;
      done: number;
      total: number;
    };
    expect(v.entries).toEqual([]);
    expect(v.current).toBeNull();
    expect(v.done).toBe(0);
    expect(v.total).toBe(0);
  });

  test("ratified entries carry labels in order; current is the first not-done", () => {
    const { call, attemptOn } = seed();
    call("proposeSyllabus", { track: "trk", concepts: ["c1", "c2", "c3"], session: "keep" });
    call("ratifySyllabus", { track: "trk", approved: ["c1", "c2", "c3"] });
    attemptOn("c1", "i1", "a1"); // the done gate reads real attempt evidence (ADR-0005)
    call("progressSyllabus", { track: "trk", concept: "c1", status: "done" });
    call("progressSyllabus", { track: "trk", concept: "c2", status: "in_progress" });
    const v = value(call("syllabusState", { track: "trk" })) as {
      entries: { concept: string; label: string; status: string; ratified: boolean }[];
      current: string | null;
      done: number;
      total: number;
    };
    expect(v.entries.map((e) => e.concept)).toEqual(["c1", "c2", "c3"]);
    expect(v.entries.map((e) => e.label)).toEqual(["Limits", "Derivatives", "Integrals"]);
    expect(v.entries.every((e) => e.ratified)).toBe(true);
    // "Where you are is the first ratified entry that isn't done."
    expect(v.current).toBe("c2");
    expect(v.done).toBe(1);
    expect(v.total).toBe(3);
  });

  test("a fully-done arc reads current null — the curriculum is complete", () => {
    const { call, attemptOn } = seed();
    call("proposeSyllabus", { track: "trk", concepts: ["c1", "c2"], session: "keep" });
    call("ratifySyllabus", { track: "trk", approved: ["c1", "c2"] });
    attemptOn("c1", "i1", "a1");
    attemptOn("c2", "i2", "a2");
    call("progressSyllabus", { track: "trk", concept: "c1", status: "done" });
    call("progressSyllabus", { track: "trk", concept: "c2", status: "done" });
    const v = value(call("syllabusState", { track: "trk" })) as {
      current: string | null;
      done: number;
      total: number;
    };
    expect(v.current).toBeNull();
    expect(v.done).toBe(2);
    expect(v.total).toBe(2);
  });

  test("only RATIFIED entries count toward the cursor and totals", () => {
    const { call } = seed();
    // Proposed but never ratified: present in entries, but not the committed plan.
    call("proposeSyllabus", { track: "trk", concepts: ["c1", "c2"], session: "keep" });
    const v = value(call("syllabusState", { track: "trk" })) as {
      entries: { concept: string; ratified: boolean }[];
      current: string | null;
      total: number;
    };
    expect(v.entries).toHaveLength(2);
    expect(v.entries.every((e) => !e.ratified)).toBe(true);
    expect(v.current).toBeNull();
    expect(v.total).toBe(0);
  });

  test("a wrong-guess handle resolves to the session's Track instead of wedging", () => {
    const { call } = seed();
    call("proposeSyllabus", { track: "trk", concepts: ["c1"], session: "keep" });
    call("ratifySyllabus", { track: "trk", approved: ["c1"] });
    const v = value(call("syllabusState", { track: "track:guessed-wrong" })) as {
      current: string | null;
    };
    expect(v.current).toBe("c1");
  });
});

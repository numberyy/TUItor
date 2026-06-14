import { describe, expect, test } from "bun:test";
import type { DispatchResponse, JudgeRubric } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { HINTS, req } from "./helpers";

// The judge routes over the real Dispatch seam (v0.2): the `judge`-caller polls judgeNext and
// submits via judgeSubmit; submitExplainBack enqueues a live explain-back; judgeDeferred is the
// renderer's read of deferred-with-notes rows. Plus the ADR-0020 read-out: a tainted-session verdict
// read back out through judgeDeferred taints the reading session. Injected clock, zero tokens.

const RUBRIC: JudgeRubric = {
  version: 1,
  criteria: [{ id: "c", description: "explains it" }],
  confidenceThreshold: 0.7,
};

function value(r: DispatchResponse): unknown {
  if (r.result.outcome !== "ok") throw new Error(`expected ok, got ${JSON.stringify(r.result)}`);
  return r.result.value;
}
function refusal(r: DispatchResponse): { refused: string } {
  if (r.result.outcome !== "refusal") throw new Error("expected refusal");
  return r.result.refusal;
}

// Drive a session that proposes + schedules a judged explain-back (with a rubric), opens a review,
// and submits the explain-back so it lands on the judge queue. Returns the caller + the queue row id.
function seedJudged(d: Dispatch, S: string, tainted = false): number {
  let t = 1_000_000;
  let n = 0;
  const next = () => (t += 1000);
  const call = (m: string, p: unknown, caller: "agent" | "renderer" | "judge" = "agent") =>
    d.handle(req(m, p, next(), `${S}-${n++}`, S, caller));

  call("openTrack", { id: "trk", topic: "Rust", session: S });
  call("openSession", { id: S, track: "trk" });
  if (tainted) {
    call("restrictSession", { session: S, cause: { origin: "paste", detail: "pasted" } });
  }
  call("upsertConcept", { id: "c1", label: "Own", track: "trk", session: S, prereqs: [] });
  call("openActivity", { id: "a1", session: S, kind: "lesson" });
  call("propose", {
    proposal: {
      id: "e1",
      graderType: "judged",
      prompt: "Explain ownership.",
      body: { format: "explain_back", rubric: "say it back", judgeRubric: RUBRIC },
      hints: HINTS,
      artifactRef: { artifact: "prefab", name: "explain", props: {} },
      conceptLinks: ["c1"],
      activityId: "a1",
    },
    session: S,
  });
  call("ratify", { item: "e1", verdict: "kept" });
  call("schedule", { item: "e1" });
  call("startReview", {});
  call("reviewNext", {});
  call("reviewSubmit", {
    signal: {
      kind: "attempted",
      item: "e1",
      activity: "a1",
      response: "my explanation",
      outcome: { adapter: "judged", report: { fsrsGrade: "good" } },
      hintsUsed: 0,
      context: "review",
    },
  });
  const queue = value(call("judgeDeferred", {})) as { id: number }[];
  const row = queue[0];
  if (!row) throw new Error("no deferred row enqueued");
  return row.id;
}

describe("judge routes over Dispatch", () => {
  test("judgeNext serves a JudgeRequest; judgeSubmit grades it and drains the row", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const id = seedJudged(d, "S");

    const next = value(d.handle(req("judgeNext", {}, 2_000_000, "j-0", undefined, "judge"))) as {
      id: number;
      item: { id: string };
      rubric: { confidenceThreshold: number };
    } | null;
    expect(next?.id).toBe(id);
    expect(next?.item.id).toBe("e1");

    const submitted = value(
      d.handle(
        req(
          "judgeSubmit",
          {
            id,
            verdict: { verdict: "solid", misconceptions: [], confidence: 0.9, rationale: "ok" },
          },
          2_000_100,
          "j-1",
          undefined,
          "judge",
        ),
      ),
    ) as { graded: boolean; grade: string };
    expect(submitted.graded).toBe(true);
    expect(submitted.grade).toBe("good");

    // The row is drained — the owning session S now sees an empty deferred queue (finding: per-session).
    const after = value(d.handle(req("judgeDeferred", {}, 2_000_200, "S-q", "S", "renderer")));
    expect(after).toHaveLength(0);
  });

  test("a below-confidence verdict defers; judgeDeferred surfaces the notes", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const id = seedJudged(d, "S");

    const submitted = value(
      d.handle(
        req(
          "judgeSubmit",
          {
            id,
            verdict: {
              verdict: "gaps",
              misconceptions: ["m"],
              confidence: 0.4,
              rationale: "unsure",
            },
          },
          2_000_100,
          "j-1",
          undefined,
          "judge",
        ),
      ),
    ) as { graded: boolean; notes?: { rationale: string } };
    expect(submitted.graded).toBe(false);
    expect(submitted.notes?.rationale).toBe("unsure");

    // The renderer surfaces the notes via the per-session read (the row's owning session S; finding).
    const queue = value(d.handle(req("judgeDeferred", {}, 2_000_200, "S-q", "S", "renderer"))) as {
      id: number;
      notes?: { rationale: string };
    }[];
    expect(queue[0]?.notes?.rationale).toBe("unsure");

    // The learner self-grades the deferred row.
    const self = value(
      d.handle(req("judgeSelfGrade", { id, selfGrade: "good" }, 2_000_300, "S-z", "S", "renderer")),
    ) as { graded: boolean };
    expect(self.graded).toBe(true);
    expect(
      value(d.handle(req("judgeDeferred", {}, 2_000_400, "S-q2", "S", "renderer"))),
    ).toHaveLength(0);
  });

  test("submitExplainBack enqueues a live explain-back for the judge", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    seedJudged(d, "S"); // proposes + schedules e1 (also enqueues one via review)
    // Drain the review-enqueued row first so we isolate the live one.
    const first = value(d.handle(req("judgeNext", {}, 3_000_000, "j-0", undefined, "judge"))) as {
      id: number;
    } | null;
    if (first) {
      d.handle(
        req(
          "judgeSubmit",
          {
            id: first.id,
            verdict: { verdict: "solid", misconceptions: [], confidence: 0.9, rationale: "ok" },
          },
          3_000_010,
          "j-1",
          undefined,
          "judge",
        ),
      );
    }
    const live = value(
      d.handle(
        req(
          "submitExplainBack",
          { item: "e1", response: "live answer", activity: "a1" },
          3_000_100,
          "S-live",
          "S",
          "renderer",
        ),
      ),
    ) as { deferred: boolean };
    expect(live.deferred).toBe(true);
    const next = value(d.handle(req("judgeNext", {}, 3_000_200, "j-2", undefined, "judge"))) as {
      response: string;
    };
    expect(next.response).toBe("live answer");
  });

  test("submitExplainBack refuses a non-judged Item", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    seedJudged(d, "S");
    const r = d.handle(
      req(
        "submitExplainBack",
        { item: "no-such", response: "x" },
        4_000_000,
        "S-x",
        "S",
        "renderer",
      ),
    );
    expect(refusal(r).refused).toBe("submitExplainBack");
  });
});

describe("judgeDeferred is session-scoped (finding) — and its taint stays with the owning session", () => {
  test("a born-tainted defer row is visible to its owning session and NOT to another session", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    // Enqueue + defer a verdict in a TAINTED session S; its deferred row is born tainted.
    const id = seedJudged(d, "S", true);
    expect(d.sessionRestricted("S")).toBe(true);
    d.handle(
      req(
        "judgeSubmit",
        { id, verdict: { verdict: "gaps", misconceptions: [], confidence: 0.3, rationale: "r" } },
        2_000_100,
        "j-1",
        undefined,
        "judge",
      ),
    );

    // The owning session S sees its own deferred row (the self-grade card it owns).
    const own = d.handle(req("judgeDeferred", {}, 2_000_150, "S-r", "S", "renderer"));
    expect((value(own) as { id: number }[]).length).toBe(1);

    // A DIFFERENT clean session B reads judgeDeferred and sees NOTHING — a deferred explain-back
    // belongs to the learner who attempted it, so B never surfaces (or is tainted by) S's row.
    const B = "B";
    d.handle(req("openSession", { id: B, track: "trk" }, 2_000_200, "B-0", B, "renderer"));
    expect(d.sessionRestricted(B)).toBe(false);
    const foreign = d.handle(req("judgeDeferred", {}, 2_000_300, "B-1", B, "renderer"));
    expect((value(foreign) as { id: number }[]).length).toBe(0);
    expect(d.sessionRestricted(B)).toBe(false);
  });

  test("a clean-session defer row read by its owner does not taint, and is invisible to others", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const id = seedJudged(d, "S", false);
    d.handle(
      req(
        "judgeSubmit",
        { id, verdict: { verdict: "gaps", misconceptions: [], confidence: 0.3, rationale: "r" } },
        2_000_100,
        "j-1",
        undefined,
        "judge",
      ),
    );
    // S reads its own clean row and stays clean.
    d.handle(req("judgeDeferred", {}, 2_000_150, "S-r", "S", "renderer"));
    expect(d.sessionRestricted("S")).toBe(false);
    // B never sees S's row.
    const B = "B";
    d.handle(req("openSession", { id: B, track: "trk" }, 2_000_200, "B-0", B, "renderer"));
    const foreign = d.handle(req("judgeDeferred", {}, 2_000_300, "B-1", B, "renderer"));
    expect((value(foreign) as { id: number }[]).length).toBe(0);
    expect(d.sessionRestricted(B)).toBe(false);
  });
});

import { describe, expect, test } from "bun:test";
import type { DispatchResponse } from "@tuitor/schemas";
import { Dispatch, openDb, verifySession } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// The Conductor is driven entirely through Dispatch calls from the renderer — no agent
// process is involved (doc 6 §8 decision 2). This drives a full agentless review session over
// the real Dispatch seam (envelope in, response out, journaled) and then replays the recording
// in verification mode: a recorded review session must replay byte-stably (the standing
// replay mandate). Zero tokens, zero renderer, injected clock only.

function value(r: DispatchResponse): unknown {
  expect(r.result.outcome).toBe("ok");
  if (r.result.outcome !== "ok") throw new Error("expected ok");
  return r.result.value;
}
function refusal(r: DispatchResponse): { refused: string; reason: string } {
  expect(r.result.outcome).toBe("refusal");
  if (r.result.outcome !== "refusal") throw new Error("expected refusal");
  return r.result.refusal;
}

// A Dispatch caller with its own injected clock + callId counter — no ambient time, and the
// assignment stays inside the arrow body (not embedded in a larger expression).
function caller(d: Dispatch, S: string) {
  let t = 1_000_000;
  let n = 0;
  const next = () => (t += 1000);
  const id = () => `${S}-${n++}`;
  return (m: string, p: unknown) => d.handle(req(m, p, next(), id(), S));
}

// Seed two due, scheduled Items on distinct Concepts entirely through Dispatch.
function seedReviewable(call: (m: string, p: unknown) => DispatchResponse, S: string) {
  call("openTrack", { id: "trk", topic: "Rust", session: S });
  call("openSession", { id: S, track: "trk" });
  call("openActivity", { id: "a1", session: S, kind: "lesson" });
  for (const [item, concept] of [
    ["i1", "c1"],
    ["i2", "c2"],
  ]) {
    call("upsertConcept", { id: concept, label: concept, track: "trk", session: S, prereqs: [] });
    call("propose", {
      proposal: {
        id: item,
        graderType: "deterministic",
        prompt: `prompt-${item}`,
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: [concept],
        activityId: "a1",
      },
      session: S,
    });
    call("ratify", { item, verdict: "kept" });
    call("schedule", { item });
  }
}

describe("review driven entirely through Dispatch", () => {
  test("startReview/reviewNext/reviewSubmit/reviewFinish round-trip over the seam", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const S = "rev";
    const call = caller(d, S);
    seedReviewable(call, S);

    const started = value(call("startReview", {})) as { queued: number };
    expect(started.queued).toBe(2);

    const first = value(call("reviewNext", {})) as { done: boolean; item: string; handle: string };
    expect(first.done).toBe(false);
    expect(first.handle).toBe("review");

    const submitted = value(
      call("reviewSubmit", {
        signal: {
          kind: "attempted",
          item: first.item,
          activity: "a1",
          response: "a",
          outcome: { adapter: "deterministic", correct: true },
          hintsUsed: 0,
          context: "review",
        },
      }),
    ) as { deferred: boolean };
    expect(submitted.deferred).toBe(false);

    const second = value(call("reviewNext", {})) as { done: boolean; item: string };
    call("reviewSubmit", {
      signal: {
        kind: "attempted",
        item: second.item,
        activity: "a1",
        response: "a",
        outcome: { adapter: "deterministic", correct: true },
        hintsUsed: 0,
        context: "review",
      },
    });

    const done = value(call("reviewNext", {})) as { done: boolean };
    expect(done.done).toBe(true);

    const ticket = value(call("reviewFinish", {})) as { source: string; items: string[] };
    expect(ticket.source).toBe("reviewed_well");
    expect(ticket.items.sort()).toEqual(["i1", "i2"]);

    // The whole recorded session replays byte-stably in verification mode.
    const verified = verifySession(d.journal, S);
    expect(verified.ok).toBe(true);
  });

  test("submit for a non-mounted Item Refuses at the seam", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const S = "rev2";
    const call = caller(d, S);
    seedReviewable(call, S);
    call("startReview", {});
    const first = value(call("reviewNext", {})) as { item: string };
    const other = first.item === "i1" ? "i2" : "i1";
    const r = refusal(
      call("reviewSubmit", {
        signal: {
          kind: "attempted",
          item: other,
          activity: "a1",
          response: "a",
          outcome: { adapter: "deterministic", correct: true },
          hintsUsed: 0,
          context: "review",
        },
      }),
    );
    expect(r.refused).toBe("submit");
  });

  test("malformed reviewSubmit params Refuse cleanly, never crash", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const S = "rev3";
    seedReviewable(caller(d, S), S);
    d.handle(req("startReview", {}, 2_000_000, "x0", S));
    const r = refusal(
      d.handle(req("reviewSubmit", { signal: { kind: "nope" } }, 2_000_001, "x1", S)),
    );
    expect(r.reason).toContain("malformed params");
  });
});

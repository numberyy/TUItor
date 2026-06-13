import { expect, test } from "bun:test";
import type { Item } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// ratify-edited end-to-end (v0.2; closes the v0.1 leftover). The direct ratify route carries the
// FULL edited Item and applies it in one transaction; the edited content then schedules. The Signal
// path keeps refusing a bare `edited` (a diff cannot reconstruct an Item — finding) — regression.

function seeded() {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  const S = "es";
  let t = 1000;
  const next = () => (t += 10);
  const call = (m: string, p: unknown) => d.handle(req(m, p, next(), `${S}-${t}`, S));
  call("openTrack", { id: "t", topic: "JS", session: S });
  call("openSession", { id: S, track: "t" });
  call("upsertConcept", { id: "c", label: "C", track: "t", prereqs: [], session: S });
  call("openActivity", { id: "a", session: S, kind: "quiz" });
  call("propose", {
    proposal: {
      id: "i",
      graderType: "deterministic",
      prompt: "Old?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["c"],
      activityId: "a",
    },
    session: S,
  });
  return { d, S, call };
}

function editedItem(): Item {
  return {
    version: 1,
    id: "i",
    graderType: "deterministic",
    status: "proposed",
    prompt: "Edited prompt?",
    body: { format: "mcq", options: ["x", "y", "z"], answerIndex: 1 },
    hints: HINTS,
    artifactRef: REF,
    conceptLinks: ["c"],
    episodeAnchor: "moment:1",
    provenance: { sessionId: "es", tainted: false },
  };
}

test("ratify(edited) applies the full edited Item and it schedules with edited content", () => {
  const { call } = seeded();
  const res = call("ratify", { item: "i", verdict: "edited", edited: editedItem() }) as {
    result: { outcome: string; value: Item };
  };
  expect(res.result.outcome).toBe("ok");
  expect(res.result.value.status).toBe("ratified");
  expect(res.result.value.prompt).toBe("Edited prompt?");

  const sched = call("schedule", { item: "i" }) as { result: { outcome: string; value: Item } };
  expect(sched.result.outcome).toBe("ok");
  expect(sched.result.value.status).toBe("scheduled");
  // The scheduled body is the EDITED body, not the stale proposal.
  const state = call("itemState", { item: "i" }) as { result: { value: Item } };
  expect(state.result.value.prompt).toBe("Edited prompt?");
  expect(state.result.value.body).toEqual({
    format: "mcq",
    options: ["x", "y", "z"],
    answerIndex: 1,
  });
});

test("ratify(edited) without the edited Item refuses (no silent stale ratify)", () => {
  const { call } = seeded();
  const res = call("ratify", { item: "i", verdict: "edited" }) as { result: { outcome: string } };
  expect(res.result.outcome).toBe("refusal");
  // The item stayed proposed.
  const state = call("itemState", { item: "i" }) as { result: { value: Item } };
  expect(state.result.value.status).toBe("proposed");
});

test("the item_ratified Signal still refuses a bare edited verdict (regression)", () => {
  const { call } = seeded();
  const res = call("record", {
    signal: { kind: "item_ratified", item: "i", decision: { verdict: "edited", diff: "(edited)" } },
  }) as { result: { outcome: string } };
  expect(res.result.outcome).toBe("refusal");
});

test("ratify(edited) lands an item_edited Episode moment (plans/10)", () => {
  const { d, call } = seeded();
  call("ratify", { item: "i", verdict: "edited", edited: editedItem() });
  const moment = (d as unknown as { db: import("bun:sqlite").Database }).db
    .query<{ kind: string }, []>(
      "SELECT kind FROM episode_moments WHERE kind = 'item_edited' ORDER BY rowid DESC LIMIT 1",
    )
    .get();
  expect(moment?.kind).toBe("item_edited");
});

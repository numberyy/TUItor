import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "../src/index";
import { freeQuestion, PLAN, req } from "./helpers";

// A Refusal is the teaching rules saying no — correct, pedagogical behavior (CONTEXT). An internal
// error (a SQLite failure, a corrupt stored record, a programming bug) is NOT a Refusal: dressing it
// as one would let a caller "follow a permitted alternative" while the real failure is silently
// swallowed. Dispatch distinguishes them: an internal error gets its own loud `error` outcome,
// journaled, carrying no permitted alternatives.

function seeded() {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  d.handle(
    req("learnTrack", { track: "t", topic: "Search", session: "s" }, 1000, "c0", "s", "renderer"),
  );
  d.handle(
    req("tutorTurn", { turn: 1, plan: PLAN, question: freeQuestion("halving") }, 1001, "c1", "s"),
  );
  return { db, d };
}

describe("Internal errors are NOT dressed as Refusals", () => {
  test("a corrupt stored record surfaces as an internal error, journaled", () => {
    const { db, d } = seeded();
    db.query("UPDATE turns SET question = ? WHERE n = 1").run("{not valid json");
    const res = d.handle(req("trackState", {}, 2000, "c2", "s"));
    expect(res.result.outcome).toBe("error");
    if (res.result.outcome === "error") expect(res.result.error.message.length).toBeGreaterThan(0);
    const row = db
      .query<{ response: string }, []>(
        "SELECT response FROM journal WHERE method = 'trackState' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(JSON.parse(row?.response ?? "{}").result.outcome).toBe("error");
  });

  test("a genuine pedagogical 'no' is STILL a Refusal, not an error", () => {
    const { d } = seeded();
    const res = d.handle(
      req("tutorTurn", { turn: 1, question: freeQuestion("halving") }, 2000, "c2", "s"),
    );
    expect(res.result.outcome).toBe("refusal");
  });
});

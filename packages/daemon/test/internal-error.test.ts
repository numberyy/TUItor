import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "../src/index";
import { codeQuestion, freeQuestion, PLAN, req } from "./helpers";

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

  // A code answer and a review read the row before the transaction, for the sandbox run.
  test.each([
    ["trackState", {}],
    ["answer", { kind: "text", text: "x", turn: 1 }],
    ["answer", { kind: "code", code: "let x;", turn: 1 }],
    ["reviewCard", { track: "t", card: 1, reply: { kind: "code", code: "let x;" } }],
  ])("a stored question that does not fit the schema: %s %j is an error, with its journal row", (method, params) => {
    const { db, d } = seeded();
    const stored = JSON.stringify({ ...codeQuestion("halving"), form: "unknown" });
    db.query("UPDATE turns SET question = ? WHERE n = 1").run(stored);
    const res = d.handle(req(method, params, 2000, "c2", "s", "renderer"));
    expect(res.result.outcome).toBe("error");
    expect(d.journal.read("s").at(-1)?.response).toEqual(res);
  });
});

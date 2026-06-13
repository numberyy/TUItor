import { describe, expect, test } from "bun:test";
import { Dispatch, openDb, Registrar } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// A Refusal is the teaching rules saying no — correct, pedagogical behavior (CONTEXT). An
// internal error (a SQLite failure, a corrupt stored record, a programming bug) is NOT a
// Refusal: dressing it as one would let a caller "follow a permitted alternative" while the
// real failure is silently swallowed. Dispatch must distinguish them: an internal error gets
// its own loud `error` outcome, journaled, carrying no permitted alternatives (finding).

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

function seed(reg: Registrar, session: string, item: string) {
  reg.openTrack("t", "Rust", session, false);
  reg.openSession(session, "t", false);
  reg.upsertConcept("c", "Borrow", "t", [], session, false);
  reg.openActivity(`${session}-a`, session, "quiz");
  reg.propose(
    {
      id: item,
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["c"],
      activityId: `${session}-a`,
    },
    session,
    false,
  );
}

describe("Internal errors are NOT dressed as Refusals (finding)", () => {
  test("a corrupt stored record surfaces as an internal error, not a Refusal", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1000);
    seed(reg, "s", "i1");
    // Corrupt the stored content so rowToItem's JSON.parse throws (a real internal failure, not
    // a pedagogical 'no'). This is the kind of failure the old catch-all silently called a
    // refusal.
    db.query("UPDATE items SET content = ? WHERE id = ?").run("{not valid json", "i1");
    const res = d.handle(req("itemState", { item: "i1" }, 2000, "c1", "s"));
    expect(res.result.outcome).toBe("error");
    if (res.result.outcome === "error") {
      expect(res.result.error.message.length).toBeGreaterThan(0);
    }
  });

  test("the internal error is journaled (a real failure is loud, not swallowed)", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1000);
    seed(reg, "s", "i1");
    db.query("UPDATE items SET content = ? WHERE id = ?").run("{broken", "i1");
    d.handle(req("itemState", { item: "i1" }, 2000, "c1", "s"));
    const row = db
      .query<{ response: string }, [string]>(
        "SELECT response FROM journal WHERE session_id = ? AND method = 'itemState' ORDER BY id DESC LIMIT 1",
      )
      .get("s");
    const outcome = JSON.parse(row?.response ?? "{}").result.outcome;
    expect(outcome).toBe("error");
  });

  test("a genuine pedagogical 'no' is STILL a Refusal, not an error", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1000);
    seed(reg, "s", "i1");
    // reveal with no prior attempt: the Registrar's rule says no — that is a Refusal, with a
    // permitted alternative, never an internal error.
    const res = d.handle(req("mayReveal", { item: "i1" }, 2000, "c1", "s"));
    expect(res.result.outcome).toBe("refusal");
  });
});

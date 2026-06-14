import { describe, expect, test } from "bun:test";
import { Dispatch, openDb, Registrar } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// The Journal row that records a Dispatch call must commit or roll back together with the
// state change it records (roadmap storage; CONTEXT line 162: "records it in one transaction").
// A journal-append failure must never leave a committed-but-unjournaled mutation, and must
// never throw uncaught out of handle() into the socket callback — it surfaces as a loud
// internal-error response (finding). These tests make journal.append throw and assert both.

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

// Open a track/session/activity and one proposed item, all clean, so a later record() has a
// real Item to mutate.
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
  reg.ratify(item, "kept");
  reg.schedule(item);
}

describe("Journal append is atomic with the state change it records (finding)", () => {
  test("a journal-append failure rolls the mutation back — no unjournaled state change", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1000);
    seed(reg, "s", "i1");
    const attemptsBefore = db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM item_attempts WHERE item_id = ?")
      .get("i1")?.n;
    // Make journaling fail on the next append.
    d.journal.append = () => {
      throw new Error("disk full");
    };
    const res = d.handle(
      req(
        "record",
        {
          signal: {
            kind: "attempted",
            item: "i1",
            activity: "s-a",
            response: "a",
            outcome: { adapter: "deterministic", correct: true },
            hintsUsed: 0,
            context: "lesson",
          },
          session: "s",
        },
        2000,
        "c1",
        "s",
      ),
    );
    // The attempt INSERT (a committed state change) must NOT survive the journal failure.
    const attemptsAfter = db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM item_attempts WHERE item_id = ?")
      .get("i1")?.n;
    expect(attemptsAfter).toBe(attemptsBefore ?? 0);
    // And the failure surfaces loudly as an internal error, never as a Refusal, never a throw.
    expect(res.result.outcome).toBe("error");
  });

  test("a journal-append failure never throws out of handle() into the socket callback", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1000);
    seed(reg, "s", "i1");
    d.journal.append = () => {
      throw new Error("io error");
    };
    // handle() returns rather than throwing — the in-flight caller never hangs.
    expect(() => d.handle(req("mayReveal", { item: "i1" }, 2000, "c1", "s"))).not.toThrow();
  });
});

describe("Restriction flag and its journaled cause are written atomically (finding)", () => {
  test("a failure journaling the restriction cause leaves the session UN-restricted (no orphan flag)", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1000);
    reg.openTrack("t", "Rust", "s", false);
    reg.openSession("s", "t", false);
    d.journal.append = () => {
      throw new Error("disk full");
    };
    // The over-the-wire paste-restriction route: applyRestriction sets the flag then journals the
    // cause inside handle()'s transaction; if the journal fails, the flag write must roll back too —
    // applyRestriction is idempotent, so a flag set without a cause could never be backfilled
    // (ADR-0027: restriction is journaled with cause). handle() never throws into the socket: the
    // journal failure surfaces as a loud internal-error response, not a Refusal, not a throw.
    const res = d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "paste", detail: "big paste" } },
        5,
        "r0",
        "s",
        "renderer",
      ),
    );
    expect(res.result.outcome).toBe("error"); // the failure is loud, not swallowed, never a Refusal
    expect(d.sessionRestricted("s")).toBe(false); // and the flag did NOT survive the cause failure
  });
});

import { describe, expect, test } from "bun:test";
import type { RestrictionCause } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

// Open a session with one item born in it. `tainted` controls the session/item birth taint.
function sessionWithItem(reg: Registrar, session: string, itemId: string, tainted: boolean) {
  reg.openTrack("t", "Rust", session, tainted);
  reg.openSession(session, "t", tainted);
  reg.upsertConcept("c", "Borrow", "t", [], session, tainted);
  reg.openActivity(`${session}-a`, session, "quiz");
  reg.propose(
    {
      id: itemId,
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["c"],
      activityId: `${session}-a`,
    },
    session,
    tainted,
  );
}

describe("Taint stickiness (ADR-0020 §1)", () => {
  test("an explicit restrictSession marks the session and reads back restricted", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1);
    reg.openTrack("t", "Rust", "s", false);
    reg.openSession("s", "t", false);
    expect(d.sessionRestricted("s")).toBe(false);
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "paste", detail: "big paste" } },
        10,
        "r0",
        "s",
        "renderer",
      ),
    );
    expect(d.sessionRestricted("s")).toBe(true);
  });

  test("removal can't untaint: there is no clear path — taint only ever sets", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1);
    reg.openTrack("t", "Rust", "s", false);
    reg.openSession("s", "t", false);
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "ingestion", detail: "pdf" } },
        10,
        "r0",
        "s",
        "renderer",
      ),
    );
    // No API clears it; a second call cannot lower it.
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "paste", detail: "noise" } },
        20,
        "r1",
        "s",
        "renderer",
      ),
    );
    expect(d.sessionRestricted("s")).toBe(true);
  });

  test("tainting an already-tainted session is idempotent and preserves the original cause", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1);
    reg.openTrack("t", "Rust", "s", false);
    reg.openSession("s", "t", false);
    const first: RestrictionCause = { origin: "ingestion", detail: "the original pdf" };
    d.handle(req("restrictSession", { session: "s", cause: first }, 10, "r0", "s", "renderer"));
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "paste", detail: "a later paste" } },
        20,
        "r1",
        "s",
        "renderer",
      ),
    );
    // applyRestriction journals the cause row exactly once (its callId ends in `:restrict`); the
    // second wire call early-returns before journaling another, so only the first cause survives.
    // (handle() journals its own outer envelope per call — those are the wire round-trip, not the
    // cause row; the idempotency property is about the single cause-bearing row.)
    const causeRows = db
      .query<{ request: string }, [string]>(
        "SELECT request FROM journal WHERE session_id = ? AND method = 'restrictSession' AND json_extract(request, '$.callId') LIKE '%:restrict' ORDER BY id",
      )
      .all("s");
    expect(causeRows.length).toBe(1);
    const cause = (JSON.parse(causeRows[0]?.request ?? "{}").params as { cause: RestrictionCause })
      .cause;
    expect(cause.detail).toBe("the original pdf");
  });
});

describe("The taint cause's provenance appears in the Journal (ADR-0020 §1)", () => {
  test("the journaled taint row carries origin, detail, and offending records", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1);
    reg.openTrack("t", "Rust", "s", false);
    reg.openSession("s", "t", false);
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "paste", detail: "essay", records: ["src-1"] } },
        5,
        "r0",
        "s",
        "renderer",
      ),
    );
    const row = db
      .query<{ request: string; response: string }, [string]>(
        "SELECT request, response FROM journal WHERE session_id = ? AND method = 'restrictSession'",
      )
      .get("s");
    const cause = (JSON.parse(row?.request ?? "{}").params as { cause: RestrictionCause }).cause;
    expect(cause.origin).toBe("paste");
    expect(cause.records).toEqual(["src-1"]);
    expect(JSON.parse(row?.response ?? "{}").result.value.restricted).toBe(true);
  });
});

describe("Memory-out taint propagation, end-to-end (ADR-0020 §4)", () => {
  test("a record written in a tainted session taints a fresh session that reads it", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    // Session A is tainted; it gives birth to an item.
    sessionWithItem(reg, "A", "dirty", true);
    // Fresh session B opens clean.
    reg.openSession("B", "t", false);
    expect(d.sessionRestricted("B")).toBe(false);
    // B reads the tainted-origin item through Dispatch — and becomes tainted, no cooperation.
    const r = d.handle(req("itemState", { item: "dirty" }, 200, "rb", "B"));
    expect(r.result.outcome).toBe("ok");
    expect(d.sessionRestricted("B")).toBe(true);
  });

  test("the propagation is checked at Dispatch before any tier logic — the journal shows the memory_out cause", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    sessionWithItem(reg, "A", "dirty", true);
    reg.openSession("B", "t", false);
    d.handle(req("itemState", { item: "dirty" }, 200, "rb", "B"));
    const taint = db
      .query<{ request: string }, [string]>(
        "SELECT request FROM journal WHERE session_id = ? AND method = 'restrictSession'",
      )
      .get("B");
    const cause = (JSON.parse(taint?.request ?? "{}").params as { cause: RestrictionCause }).cause;
    expect(cause.origin).toBe("memory_out");
    expect(cause.records).toContain("A");
  });

  test("reading a clean record never taints", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    sessionWithItem(reg, "A", "clean", false);
    reg.openSession("B", "t", false);
    d.handle(req("itemState", { item: "clean" }, 200, "rb", "B"));
    expect(d.sessionRestricted("B")).toBe(false);
  });

  test("an Item authored with tainted=false in a TAINTED session is still born tainted → re-taints a later reader", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    reg.openTrack("t", "Rust", "A", false);
    reg.openSession("A", "t", false);
    // Session A is Restricted by ingested material AFTER opening, before the agent authors anything.
    d.handle(
      req(
        "restrictSession",
        { session: "A", cause: { origin: "ingestion", detail: "doc.md" } },
        150,
        "ti",
        "A",
      ),
    );
    reg.upsertConcept("c", "Borrow", "t", [], "A", false);
    reg.openActivity("a", "A", "quiz");
    // The agent authors the Item with the tainted PARAM false — but the session is tainted, so the
    // row must be born tainted (the fix: row taint OR's in sessionTainted, like the moment write).
    reg.propose(
      {
        id: "i",
        graderType: "deterministic",
        prompt: "Q",
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["c"],
        activityId: "a",
      },
      "A",
      false,
    );
    // A fresh clean session B loads the Item → it re-taints B (memory-out), because the Item carries
    // the tainted provenance even though the author's explicit param was false (ADR-0020).
    reg.openSession("B", "t", false);
    expect(d.sessionRestricted("B")).toBe(false);
    d.handle(req("itemState", { item: "i" }, 200, "rb", "B"));
    expect(d.sessionRestricted("B")).toBe(true);
  });

  test("a read returning a mix of clean and tainted-origin records still taints", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    // Two items on the same activity, one tainted at birth, one clean, both scheduled-due.
    reg.openTrack("t", "Rust", "A", false);
    reg.openSession("A", "t", false);
    reg.upsertConcept("c", "Borrow", "t", [], "A", false);
    reg.openActivity("a", "A", "quiz");
    const propose = (id: string, tainted: boolean) =>
      reg.propose(
        {
          id,
          graderType: "deterministic",
          prompt: "Which?",
          body: MCQ,
          hints: HINTS,
          artifactRef: REF,
          conceptLinks: ["c"],
          activityId: "a",
        },
        "A",
        tainted,
      );
    propose("clean", false);
    propose("dirty", true);
    for (const id of ["clean", "dirty"]) {
      reg.ratify(id, "kept");
      reg.schedule(id);
    }
    reg.openSession("B", "t", false);
    // dueReviews returns both items; the mix must still taint B.
    const r = d.handle(req("dueReviews", { nowMs: 10 ** 13 }, 200, "due", "B"));
    expect(r.result.outcome).toBe("ok");
    expect(d.sessionRestricted("B")).toBe(true);
  });

  test("a recentStruggles read of a tainted-origin struggle Item taints the resuming session (v0.4b)", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    // Tainted session A: a struggle Item born tainted, graded "again" (a wrong attempt).
    reg.openTrack("t", "Rust", "A", false);
    reg.openSession("A", "t", false);
    reg.upsertConcept("c", "Borrow", "t", [], "A", false);
    reg.openActivity("a", "A", "quiz");
    reg.propose(
      {
        id: "dirty",
        graderType: "deterministic",
        prompt: "Which?",
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["c"],
        activityId: "a",
      },
      "A",
      true,
    );
    reg.record(
      {
        kind: "attempted",
        item: "dirty",
        activity: "a",
        response: "x",
        outcome: { adapter: "deterministic", correct: false },
        hintsUsed: 0,
        context: "lesson",
      },
      "A",
    );
    // Fresh session B opens clean, on the same Track.
    reg.openSession("B", "t", false);
    expect(d.sessionRestricted("B")).toBe(false);
    // B reads its recent struggles (the route resolves the Track from the session) — and is tainted
    // by the tainted-origin struggle prompt it loads (ADR-0020 memory-out via the route's taintConsumed).
    const r2 = d.handle(req("recentStruggles", { session: "B" }, 300, "rs", "B"));
    expect(r2.result.outcome).toBe("ok");
    expect(d.sessionRestricted("B")).toBe(true);
  });

  test("conceptProvenance exposes a Concept's taint so `tuitor model` select can taint the focused session (v0.4)", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    reg.openTrack("t", "Rust", "A", false);
    reg.openSession("A", "t", false);
    reg.upsertConcept("c_dirty", "Ownership", "t", [], "A", true); // born tainted (ingested origin)
    reg.upsertConcept("c_clean", "Slices", "t", [], "A", false);
    // The read the model-screen SELECT path uses to decide whether to taint the focused session.
    const dirty = d.handle(req("conceptProvenance", { concept: "c_dirty" }, 200, "cp0", "X"));
    expect((dirty.result as { value: { tainted: boolean } }).value.tainted).toBe(true);
    const clean = d.handle(req("conceptProvenance", { concept: "c_clean" }, 201, "cp1", "X"));
    expect((clean.result as { value: { tainted: boolean } }).value.tainted).toBe(false);
    // An unknown Concept resolves to null (the select path then taints nothing), never a crash.
    expect(
      (
        d.handle(req("conceptProvenance", { concept: "nope" }, 202, "cp2", "X")).result as {
          value: unknown;
        }
      ).value,
    ).toBeNull();
  });

  test("placeTrack taints the placing session when a sibling Track's Concept is tainted-origin (v0.4)", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    // Track t1 under Subject "Rust" with a Concept born TAINTED (e.g. taught from an ingested PDF).
    reg.openTrack("t1", "Rust ownership", "A", false);
    reg.openSession("A", "t1", false);
    reg.upsertConcept("c_dirty", "Ownership", "t1", [], "A", true); // born tainted
    expect(
      d.handle(req("placeTrack", { subject: "Rust", session: "A" }, 100, "p1", "A")).result.outcome,
    ).toBe("ok");
    // Track t2 opens CLEAN and places under the same Subject — placeTrack returns t1's tainted sibling
    // Concept label into the agent's context, so loading it must taint t2's session (ADR-0020 memory-out).
    reg.openTrack("t2", "Rust testing", "B", false);
    reg.openSession("B", "t2", false);
    expect(d.sessionRestricted("B")).toBe(false);
    const r = d.handle(req("placeTrack", { subject: "Rust", session: "B" }, 200, "p2", "B"));
    expect(r.result.outcome).toBe("ok");
    expect(
      (r.result as { value: { siblings: { concept: string }[] } }).value.siblings,
    ).toHaveLength(1);
    expect(d.sessionRestricted("B")).toBe(true);
  });

  test("memory-out taint is itself sticky and idempotent across repeated reads", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    sessionWithItem(reg, "A", "dirty", true);
    reg.openSession("B", "t", false);
    d.handle(req("itemState", { item: "dirty" }, 200, "r1", "B"));
    d.handle(req("itemState", { item: "dirty" }, 300, "r2", "B"));
    const rows = db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM journal WHERE session_id = ? AND method = 'restrictSession'",
      )
      .get("B");
    expect(rows?.n).toBe(1); // tainted once, not on every read
  });

  test("numbers carry no taint: a mastery read of a tainted-origin concept never taints", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    sessionWithItem(reg, "A", "dirty", true);
    reg.openSession("B", "t", false);
    // mastery returns only numbers (coverage/retention) — no text-bearing record, no taint.
    d.handle(req("mastery", { concept: "c" }, 200, "m", "B"));
    expect(d.sessionRestricted("B")).toBe(false);
  });

  // Consolidation / deletion-test property (ADR-0027; audit P2-E): ALL memory-out propagation flows
  // through the ONE Trust-module seam dispatch calls in handle() (trust.propagate), driven by a route's
  // opt-in `restriction` declaration — never per-route bespoke code. itemState DECLARES its seam, so it
  // restricts; exportItems returns the SAME text-bearing Item but DECLARES no seam (it is an
  // EXPORT/DISPLAY read, never loaded into a session), so it propagates nothing. The seam is single and
  // opt-in: deleting trust.ts would break propagation in exactly that one place, not route-by-route.
  test("propagation is single-seam: a declared read restricts, an undeclared text read does not", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    sessionWithItem(reg, "A", "dirty", true);
    // A fresh session reading the tainted-origin Item through exportItems (NO restriction declaration)
    // stays Trusted — propagation is not scattered per-route, it is the one declared seam or nothing.
    reg.openSession("C", "t", false);
    const exp = d.handle(req("exportItems", {}, 250, "undecl", "C"));
    expect(exp.result.outcome).toBe("ok");
    expect(d.sessionRestricted("C")).toBe(false);
    // The SAME Item through itemState (which DOES declare the seam) restricts — same mechanism, one place.
    reg.openSession("B", "t", false);
    d.handle(req("itemState", { item: "dirty" }, 200, "decl", "B"));
    expect(d.sessionRestricted("B")).toBe(true);
  });
});

// Seed one Item, born in `session`, walked all the way to `scheduled` so it is due now and
// surfaces in review/recap. `tainted` controls the session/item birth taint. The Item links a
// Concept on the same Track so the Track-scoped recap/due query finds it.
function seedScheduled(
  reg: Registrar,
  track: string,
  session: string,
  itemId: string,
  tainted: boolean,
) {
  reg.openTrack(track, "Rust", session, tainted);
  reg.openSession(session, track, tainted);
  reg.upsertConcept("c", "Borrow", track, [], session, tainted);
  reg.openActivity(`${session}-a`, session, "quiz");
  reg.propose(
    {
      id: itemId,
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["c"],
      activityId: `${session}-a`,
    },
    session,
    tainted,
  );
  reg.ratify(itemId, "kept");
  reg.schedule(itemId);
}

describe("Memory-out taint through the Conductor and resume (ADR-0020 §4, finding)", () => {
  // ADR-0020 names "review judging" and "cold-resume seeds" as loads that must taint the
  // reading session. These are the paths a tainted Track's Items actually surface in v0.1
  // (offline review and the cold-resume recap), and the Conductor pulls the due Items via the
  // Registrar internally — so the propagation must cover what the session consumed, not just
  // what a route's response literally carries. Each case taints with ZERO caller cooperation.

  test("an offline review of a tainted-origin Item taints the reviewing session", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    // A tainted session births a scheduled (due) Item.
    seedScheduled(reg, "t", "A", "dirty", true);
    // A fresh clean Review session B starts a review — far-future clock so the Item is due.
    reg.openSession("B", "t", false);
    expect(d.sessionRestricted("B")).toBe(false);
    const started = d.handle(req("startReview", {}, 10 ** 13, "sr", "B"));
    expect(started.result.outcome).toBe("ok");
    // startReview returns only a count, yet B has consumed the tainted due queue — B is tainted.
    expect(d.sessionRestricted("B")).toBe(true);
  });

  test("reviewNext mounting a tainted-origin Item taints the reviewing session", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    seedScheduled(reg, "t", "A", "dirty", true);
    reg.openSession("B", "t", false);
    d.handle(req("startReview", {}, 10 ** 13, "sr", "B"));
    // Even if startReview's propagation were removed, next() surfaces the Item's prompt text.
    const step = d.handle(req("reviewNext", {}, 10 ** 13, "rn", "B"));
    expect(step.result.outcome).toBe("ok");
    expect(d.sessionRestricted("B")).toBe(true);
  });

  test("a cold-resume recap of a tainted-origin Item taints the resuming session", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    seedScheduled(reg, "t", "A", "dirty", true);
    // resumeTrack composes a cold recap from the Track's due+recent Items (A is closed-less but
    // far in the past relative to the resume clock, so the window has lapsed → cold).
    reg.closeSession("A");
    const plan = d.handle(req("resumeTrack", { track: "t", newSession: "B" }, 10 ** 13, "rt"));
    expect(plan.result.outcome).toBe("ok");
    // The fresh cold Session B was seeded with the tainted recap — it is tainted, no cooperation.
    expect(d.sessionRestricted("B")).toBe(true);
  });

  test("a clean Track's review never taints the reviewing session", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    seedScheduled(reg, "t", "A", "clean", false);
    reg.openSession("B", "t", false);
    d.handle(req("startReview", {}, 10 ** 13, "sr", "B"));
    d.handle(req("reviewNext", {}, 10 ** 13, "rn", "B"));
    expect(d.sessionRestricted("B")).toBe(false);
  });

  test("the reviewing session's taint records the memory_out cause in the Journal", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 100);
    seedScheduled(reg, "t", "A", "dirty", true);
    reg.openSession("B", "t", false);
    d.handle(req("startReview", {}, 10 ** 13, "sr", "B"));
    const taint = db
      .query<{ request: string }, [string]>(
        "SELECT request FROM journal WHERE session_id = ? AND method = 'restrictSession'",
      )
      .get("B");
    const cause = (JSON.parse(taint?.request ?? "{}").params as { cause: RestrictionCause }).cause;
    expect(cause.origin).toBe("memory_out");
    expect(cause.records).toContain("A");
  });
});

describe("restrictSession is routable over the wire (uniform seam)", () => {
  test("a restrictSession envelope marks the session and returns ok", () => {
    const { db, d } = mk();
    const reg = new Registrar(db, () => 1);
    reg.openTrack("t", "Rust", "s", false);
    reg.openSession("s", "t", false);
    const r = d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "paste", detail: "x" } },
        5,
        "t0",
        "s",
      ),
    );
    expect(r.result.outcome).toBe("ok");
    expect(d.sessionRestricted("s")).toBe(true);
  });

  test("a restrictSession envelope with a malformed cause is Refused, never throws", () => {
    const { d } = mk();
    const r = d.handle(
      req("restrictSession", { session: "s", cause: { origin: "bogus" } }, 5, "t1", "s"),
    );
    expect(r.result.outcome).toBe("refusal");
  });
});

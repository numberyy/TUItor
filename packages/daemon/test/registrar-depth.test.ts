import { describe, expect, test } from "bun:test";
import type { ArtifactRef, Item, ItemBody, Signal } from "@tuitor/schemas";
import { type ItemProposal, openDb, Registrar } from "../src/index";

// Registrar/Grader depth sweep (roadmap/01 test surface; plans/08, plans/11). Extends
// registrar.test.ts with the boundaries the test-depth mandate names: ratify keep/edit/drop each
// observable in state; activity auto-close in every ordering; the full DAG case set including the
// accepted diamond; mastery zero-evidence = unexplored; hint/reveal escalation repeated at the
// top of the ladder; one-transaction-per-Signal proven by a forced mid-transaction failure; a
// not-yet-due review does not reschedule. All over in-memory SQLite, injected clock, zero tokens.

const HINTS: Item["hints"] = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];
const MCQ: ItemBody = { format: "mcq", options: ["a", "b"], answerIndex: 0 };
const REF: ArtifactRef = { artifact: "prefab", name: "quiz", props: {} };
const DAY = 24 * 60 * 60 * 1000;

function mkClock(start = 1_000_000) {
  let t = start;
  const clock = () => t;
  clock.set = (v: number) => {
    t = v;
  };
  clock.advance = (ms: number) => {
    t += ms;
  };
  return clock;
}

function setup(start?: number) {
  const clock = mkClock(start);
  const db = openDb(":memory:");
  const reg = new Registrar(db, clock);
  reg.openTrack("trk", "Rust", "sess", false);
  reg.openSession("sess", "trk", false);
  reg.upsertConcept("c1", "Borrowing", "trk", [], "sess", false);
  return { clock, db, reg };
}

function proposeItem(reg: Registrar, id: string, activity: string, extra?: Partial<ItemProposal>) {
  return reg.propose(
    {
      id,
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["c1"],
      activityId: activity,
      ...extra,
    },
    "sess",
    false,
  );
}

function attempt(item: string, activity: string, correct: boolean, hintsUsed = 0): Signal {
  return {
    kind: "attempted",
    item,
    activity,
    response: correct ? "a" : "b",
    outcome: { adapter: "deterministic", correct },
    hintsUsed,
    context: "lesson",
  };
}

function editedItem(stored: Item, prompt: string): Item {
  return { ...stored, prompt };
}

describe("ratify — keep, edit, and drop are each observable in stored state (plans/11)", () => {
  test("keep ratifies: status becomes ratified, content unchanged", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const before = reg.itemState("i1") as Item;
    const r = reg.ratify("i1", "kept");
    expect(r.ok).toBe(true);
    const after = reg.itemState("i1") as Item;
    expect(after.status).toBe("ratified");
    expect(after.prompt).toBe(before.prompt);
  });

  test("edit ratifies with the edited content written through", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const stored = reg.itemState("i1") as Item;
    const r = reg.ratify("i1", "edited", editedItem(stored, "A sharper prompt?"));
    expect(r.ok).toBe(true);
    const after = reg.itemState("i1") as Item;
    expect(after.status).toBe("ratified");
    expect(after.prompt).toBe("A sharper prompt?");
  });

  test("drop leaves the item a proposal forever — it never schedules", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const r = reg.ratify("i1", "dropped");
    expect(r.ok).toBe(true);
    expect(reg.itemState("i1")?.status).toBe("proposed");
    expect(reg.schedule("i1").ok).toBe(false);
  });

  test("ratifying a nonexistent item is a Refusal, not a crash", () => {
    const { reg } = setup();
    const r = reg.ratify("ghost", "kept");
    expect(r.ok).toBe(false);
  });

  test("an edited verdict via the item_ratified Signal is refused, never silently kept stale", () => {
    // The Signal carries only a diff string, which cannot reconstruct a full Item. Applying it
    // would silently ratify the pre-edit body — so the Signal path refuses an edited verdict and
    // steers to the direct ratify call (finding). The proposal stays proposed, unchanged.
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const before = reg.itemState("i1")?.prompt;
    const r = reg.record(
      { kind: "item_ratified", item: "i1", decision: { verdict: "edited", diff: "(edited)" } },
      "sess",
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.permitted[0]?.method).toBe("ratify");
    expect(reg.itemState("i1")?.status).toBe("proposed");
    expect(reg.itemState("i1")?.prompt).toBe(before as string);
  });

  test("a direct edited verdict without the edited Item is refused, not silently kept stale", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const r = reg.ratify("i1", "edited"); // no edited Item supplied
    expect(r.ok).toBe(false);
    expect(reg.itemState("i1")?.status).toBe("proposed");
  });

  test("an edited item that fails its own schema parse refuses, leaving the proposal intact", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const stored = reg.itemState("i1") as Item;
    // A bad edit (empty hint ladder) must not be written — the proposal stays proposed.
    expect(() =>
      reg.ratify("i1", "edited", { ...stored, hints: [] as unknown as Item["hints"] }),
    ).toThrow();
    expect(reg.itemState("i1")?.status).toBe("proposed");
  });
});

describe("activity auto-close — every ordering plans/11 §3 names", () => {
  test("opening a new Activity closes the previous open one", () => {
    const { reg, db } = setup();
    reg.openActivity("a1", "sess", "quiz");
    reg.openActivity("a2", "sess", "flash");
    const a1 = db
      .query<{ closed_ms: number | null }, [string]>(
        "SELECT closed_ms FROM activities WHERE id = ?",
      )
      .get("a1");
    const a2 = db
      .query<{ closed_ms: number | null }, [string]>(
        "SELECT closed_ms FROM activities WHERE id = ?",
      )
      .get("a2");
    expect(a1?.closed_ms).not.toBeNull();
    expect(a2?.closed_ms).toBeNull();
  });

  test("a long chain of opens leaves exactly one Activity open", () => {
    const { reg, db } = setup();
    for (const id of ["a1", "a2", "a3", "a4", "a5"]) reg.openActivity(id, "sess", "quiz");
    const open = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM activities WHERE closed_ms IS NULL")
      .get();
    expect(open?.n).toBe(1);
  });

  test("session end closes all open Activities and flushes the ratify card (proposals surface)", () => {
    const { reg, db } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "p1", "a1");
    // A second activity is opened (closing a1) but never closed before session end.
    reg.openActivity("a2", "sess", "flash");
    proposeItem(reg, "p2", "a2");
    // The proposals are surfaceable at their activity-close (the ratify card source).
    expect(reg.pendingProposals("a1").length).toBe(1);
    expect(reg.pendingProposals("a2").length).toBe(1);
    reg.closeSession("sess");
    const open = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM activities WHERE closed_ms IS NULL")
      .get();
    expect(open?.n).toBe(0);
    // Session end does not auto-ratify: proposals remain proposed until a verdict (drop is the
    // default non-action) — they are surfaced, not silently kept.
    expect(reg.itemState("p1")?.status).toBe("proposed");
    expect(reg.itemState("p2")?.status).toBe("proposed");
  });

  test("closing an already-closed activity is idempotent (re-close stamps the same close time)", () => {
    const { reg, db } = setup();
    reg.openActivity("a1", "sess", "quiz");
    reg.openActivity("a2", "sess", "flash"); // closes a1 at this clock
    const firstClose = db
      .query<{ closed_ms: number }, [string]>("SELECT closed_ms FROM activities WHERE id = ?")
      .get("a1")?.closed_ms;
    reg.closeActivity("a1");
    const secondClose = db
      .query<{ closed_ms: number }, [string]>("SELECT closed_ms FROM activities WHERE id = ?")
      .get("a1")?.closed_ms;
    // closeActivity re-stamps with the current clock; with the clock unmoved this is the same value.
    expect(secondClose).toBe(firstClose as number);
  });

  test("session end with zero open activities leaves zero open activities", () => {
    const { reg, db } = setup();
    reg.closeSession("sess");
    const open = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM activities WHERE closed_ms IS NULL")
      .get();
    expect(open?.n).toBe(0);
  });
});

describe("Concept DAG — the full case set (plans/11 §1)", () => {
  test("a self-edge is Refused", () => {
    const { reg } = setup();
    reg.upsertConcept("a", "A", "trk", [], "sess", false);
    expect(reg.upsertConcept("a", "A", "trk", ["a"], "sess", false).ok).toBe(false);
  });

  test("a 2-cycle is Refused", () => {
    const { reg } = setup();
    reg.upsertConcept("a", "A", "trk", [], "sess", false);
    reg.upsertConcept("b", "B", "trk", ["a"], "sess", false);
    expect(reg.upsertConcept("a", "A", "trk", ["b"], "sess", false).ok).toBe(false);
  });

  test("a long cycle (4 nodes) is Refused", () => {
    const { reg } = setup();
    reg.upsertConcept("a", "A", "trk", [], "sess", false);
    reg.upsertConcept("b", "B", "trk", ["a"], "sess", false);
    reg.upsertConcept("c", "C", "trk", ["b"], "sess", false);
    reg.upsertConcept("d", "D", "trk", ["c"], "sess", false);
    expect(reg.upsertConcept("a", "A", "trk", ["d"], "sess", false).ok).toBe(false);
  });

  test("a diamond is accepted (shared prereq, no cycle)", () => {
    const { reg } = setup();
    // top is a prereq of left and right; bottom depends on both. No cycle.
    reg.upsertConcept("top", "T", "trk", [], "sess", false);
    expect(reg.upsertConcept("left", "L", "trk", ["top"], "sess", false).ok).toBe(true);
    expect(reg.upsertConcept("right", "R", "trk", ["top"], "sess", false).ok).toBe(true);
    expect(reg.upsertConcept("bottom", "B", "trk", ["left", "right"], "sess", false).ok).toBe(true);
  });

  test("a refused cycle writes nothing (the prior edges survive untouched)", () => {
    const { reg, db } = setup();
    reg.upsertConcept("a", "A", "trk", [], "sess", false);
    reg.upsertConcept("b", "B", "trk", ["a"], "sess", false);
    const before = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM concept_edges").get()?.n;
    reg.upsertConcept("a", "A", "trk", ["b"], "sess", false); // refused
    const after = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM concept_edges").get()?.n;
    expect(after).toBe(before as number);
  });
});

describe("mayReveal / nextHintLevel — escalation including repeated calls at the top", () => {
  test("a clean escalation sequence: 1,2,3 then refused, refused, refused", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const r1 = reg.nextHintLevel("i1");
    const r2 = reg.nextHintLevel("i1");
    const r3 = reg.nextHintLevel("i1");
    const r4 = reg.nextHintLevel("i1");
    const r5 = reg.nextHintLevel("i1");
    expect(r1.ok && r1.value).toBe(1);
    expect(r2.ok && r2.value).toBe(2);
    expect(r3.ok && r3.value).toBe(3);
    expect(r4.ok).toBe(false);
    expect(r5.ok).toBe(false); // repeated call at the top stays refused, idempotently
    if (!r4.ok) expect(r4.refusal.refused).toBe("hint");
  });

  test("mayReveal stays refused across repeated calls until an attempt, then ok and stays ok", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    expect(reg.mayReveal("i1").ok).toBe(false);
    expect(reg.mayReveal("i1").ok).toBe(false); // repeated pre-attempt call stays refused
    reg.record(attempt("i1", "a1", false), "sess");
    expect(reg.mayReveal("i1").ok).toBe(true);
    expect(reg.mayReveal("i1").ok).toBe(true); // and stays permitted
  });

  test("the pre-attempt reveal Refusal offers the next hint level as the alternative", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const r = reg.mayReveal("i1");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.refusal.permitted[0]?.method).toBe("hint");
      // The offered level reflects server-side hint state: none delivered → level 1.
      expect(r.refusal.permitted[0]?.description).toContain("level 1");
    }
  });

  test("a pre-attempt reveal with the hint ladder exhausted offers no nonexistent level 4", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    // Take all three hints without ever attempting (hints and attempts are separate state).
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1"); // ladder now exhausted (max_level = 3)
    const r = reg.mayReveal("i1");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      // The only honest alternative is to attempt the Item — never "hint level 4".
      expect(r.refusal.permitted.some((p) => p.description.includes("level 4"))).toBe(false);
      expect(r.refusal.permitted.length).toBe(0);
    }
  });

  test("hint state is per-item — exhausting one item's ladder does not touch another's", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    proposeItem(reg, "i2", "a1");
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1");
    reg.nextHintLevel("i1"); // i1 exhausted
    expect(reg.nextHintLevel("i1").ok).toBe(false);
    const i2first = reg.nextHintLevel("i2");
    expect(i2first.ok && i2first.value).toBe(1);
  });
});

describe("one transaction per Signal — a forced mid-transaction failure leaves no partial writes", () => {
  test("a failed attempt write rolls back the item_attempt row too (atomicity)", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "kept");
    reg.schedule("i1");
    clock.advance(DAY); // make it due so the schedule path runs

    // Force the grade_reports INSERT (the second write in recordAttempt's transaction) to fail,
    // mid-transaction, after the item_attempts INSERT has already run. If the Registrar wraps the
    // Signal in one transaction, the whole thing rolls back and item_attempts stays empty.
    db.exec("DROP TABLE grade_reports");
    const attemptsBefore = db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM item_attempts WHERE item_id = ?")
      .get("i1")?.n;
    expect(attemptsBefore).toBe(0);
    expect(() => reg.record(attempt("i1", "a1", true), "sess")).toThrow();
    // Re-create grade_reports so we can read item_attempts back, then assert nothing was written.
    db.exec(
      "CREATE TABLE grade_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT, activity_id TEXT, recorded_ms INTEGER, raw TEXT, fsrs_grade TEXT, scheduled INTEGER)",
    );
    const attemptsAfter = db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM item_attempts WHERE item_id = ?")
      .get("i1")?.n;
    expect(attemptsAfter).toBe(0); // the attempt row was rolled back with the failed grade write
  });

  test("the item's FSRS state is unchanged after a rolled-back attempt", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "kept");
    reg.schedule("i1");
    clock.advance(DAY);
    const dueBefore = reg.itemState("i1")?.fsrs?.due;
    db.exec("DROP TABLE grade_reports");
    expect(() => reg.record(attempt("i1", "a1", true), "sess")).toThrow();
    db.exec(
      "CREATE TABLE grade_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT, activity_id TEXT, recorded_ms INTEGER, raw TEXT, fsrs_grade TEXT, scheduled INTEGER)",
    );
    // The item's schedule must not have advanced — the FSRS update was inside the same transaction.
    expect(reg.itemState("i1")?.fsrs?.due).toBe(dueBefore as string);
  });
});

describe("scheduling — a not-yet-due review does not reschedule (plans/08)", () => {
  test("an attempt strictly before the due time leaves the schedule frozen and marks scheduled=0", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "kept");
    reg.schedule("i1");
    // First attempt: a new card is due immediately, so this one advances.
    reg.record(attempt("i1", "a1", true), "sess");
    const due = reg.itemState("i1")?.fsrs?.due as string;
    const dueMs = new Date(due).getTime();

    // One millisecond before due — not yet due, must not reschedule.
    clock.set(dueMs - 1);
    reg.record(attempt("i1", "a1", true), "sess");
    expect(reg.itemState("i1")?.fsrs?.due).toBe(due);
    const last = db
      .query<{ scheduled: number }, [string]>(
        "SELECT scheduled FROM grade_reports WHERE item_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get("i1");
    expect(last?.scheduled).toBe(0);
  });

  test("an attempt exactly at the due time reschedules (the inclusive boundary)", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "kept");
    reg.schedule("i1");
    reg.record(attempt("i1", "a1", true), "sess");
    const due = reg.itemState("i1")?.fsrs?.due as string;
    const dueMs = new Date(due).getTime();

    // Exactly at due — due-only scheduling is `due <= now`, so this advances.
    clock.set(dueMs);
    reg.record(attempt("i1", "a1", true), "sess");
    const last = db
      .query<{ scheduled: number }, [string]>(
        "SELECT scheduled FROM grade_reports WHERE item_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get("i1");
    expect(last?.scheduled).toBe(1);
  });
});

describe("Episode log (doc 6 §1; CONTEXT: a Session maps to one Episode)", () => {
  type Moment = { kind: string; item_id: string | null; tainted: number };
  function moments(db: ReturnType<typeof openDb>): Moment[] {
    return db
      .query<Moment, []>("SELECT kind, item_id, tainted FROM episode_moments ORDER BY id")
      .all();
  }

  test("opening a Session opens exactly one Episode (1:1)", () => {
    const { db } = setup(); // setup() opens track + session
    const eps = db
      .query<{ id: string; session_id: string }, []>("SELECT id, session_id FROM episodes")
      .all();
    expect(eps.length).toBe(1);
    expect(eps[0]?.session_id).toBe("sess");
  });

  test("a proposed Item anchors to a real Episode moment (CONTEXT: exactly one moment)", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    // episodeAnchor is the moment id, not the activity id.
    expect(reg.itemState("i1")?.episodeAnchor).toMatch(/^moment:\d+$/);
  });

  test("record appends Episode moments for the pedagogically meaningful Signals", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1"); // item_proposed moment
    reg.ratify("i1", "kept");
    reg.schedule("i1");
    clock.advance(DAY);
    reg.record(attempt("i1", "a1", false), "sess"); // attempted moment
    reg.record({ kind: "hint_taken", item: "i1", activity: "a1", level: 1 }, "sess"); // hint_taken
    reg.record({ kind: "revealed", item: "i1", learnerInitiated: true }, "sess"); // revealed
    reg.record({ kind: "item_ratified", item: "i1", decision: { verdict: "kept" } }, "sess"); // item_kept moment

    const kinds = moments(db).map((m) => m.kind);
    expect(kinds).toContain("item_proposed");
    expect(kinds).toContain("attempted");
    expect(kinds).toContain("hint_taken");
    expect(kinds).toContain("revealed");
    expect(kinds).toContain("item_kept");
    // Every moment carries the Item it came from.
    for (const m of moments(db)) expect(m.item_id).toBe("i1");
  });

  test("an attempt's Episode moment rolls back with a failed attempt write (one transaction)", () => {
    const { reg, db, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "kept");
    reg.schedule("i1");
    clock.advance(DAY);
    const before = moments(db).length;
    db.exec("DROP TABLE grade_reports");
    expect(() => reg.record(attempt("i1", "a1", true), "sess")).toThrow();
    db.exec(
      "CREATE TABLE grade_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT, activity_id TEXT, recorded_ms INTEGER, raw TEXT, fsrs_grade TEXT, scheduled INTEGER)",
    );
    // The attempted moment was inside the same transaction as the failed grade write.
    expect(moments(db).length).toBe(before);
  });

  test("Episode moments carry birth-session taint (ADR-0020)", () => {
    const clock = mkClock();
    const db = openDb(":memory:");
    const reg = new Registrar(db, clock);
    reg.openTrack("trk", "Rust", "sess", true);
    reg.openSession("sess", "trk", true);
    reg.upsertConcept("c1", "Borrowing", "trk", [], "sess", true);
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    const tainted = db
      .query<{ tainted: number }, []>("SELECT tainted FROM episode_moments ORDER BY id LIMIT 1")
      .get();
    expect(tainted?.tainted).toBe(1);
  });
});

describe("touchSession reads the injected clock once (orchestrator finding)", () => {
  test("the stamp written equals a single clock read, not an older first-of-two read", () => {
    // A stepping clock that advances on every read. With two reads inside touchSession the
    // stamp (first read) would be strictly older than the guard (second read); with one read
    // the stamp and guard are the same value.
    let t = 1_000_000;
    const clock = () => {
      t += 1000;
      return t;
    };
    const db = openDb(":memory:");
    const reg = new Registrar(db, clock);
    reg.openTrack("trk", "Rust", "sess", false); // one read
    reg.openSession("sess", "trk", false); // one read -> opened/last_activity stamp
    const readsBefore = t;
    reg.touchSession("sess");
    const stamp = db
      .query<{ last_activity_ms: number }, [string]>(
        "SELECT last_activity_ms FROM sessions WHERE id = ?",
      )
      .get("sess")?.last_activity_ms;
    // touchSession consumed exactly one clock read, so the stamp is readsBefore + 1000.
    expect(t).toBe(readsBefore + 1000);
    expect(stamp).toBe(readsBefore + 1000);
  });
});

describe("Syllabus — re-propose preserves prior consent and progress (plans/11 §1; CONTEXT)", () => {
  type Entry = { concept_id: string; position: number; status: string; ratified: number };
  function entries(db: ReturnType<typeof openDb>): Entry[] {
    return db
      .query<Entry, []>(
        "SELECT concept_id, position, status, ratified FROM syllabus_entries ORDER BY position",
      )
      .all();
  }

  test("propose -> ratify -> progress -> re-propose keeps status and ratified", () => {
    const { reg, db } = setup();
    for (const c of ["c2", "c3"]) reg.upsertConcept(c, c, "trk", [], "sess", false);
    reg.proposeSyllabus("trk", ["c1", "c2", "c3"], "sess", false);
    reg.ratifySyllabus("trk", ["c1", "c2", "c3"]);
    // c1 must carry an attempted linked Item before it may reach done (mint-before-done, ADR-0005).
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.record(attempt("i1", "a1", true), "sess");
    expect(reg.progressSyllabus("trk", "c1", "done").ok).toBe(true);
    reg.progressSyllabus("trk", "c2", "in_progress");

    // Mid-Track revision: same membership, reordered. Consent + progress must survive.
    reg.proposeSyllabus("trk", ["c2", "c1", "c3"], "sess", false);
    const after = entries(db);
    const byId = new Map(after.map((e) => [e.concept_id, e]));
    expect(byId.get("c1")?.status).toBe("done");
    expect(byId.get("c1")?.ratified).toBe(1);
    expect(byId.get("c2")?.status).toBe("in_progress");
    expect(byId.get("c2")?.ratified).toBe(1);
    // The new order is applied (c2 before c1).
    expect(byId.get("c2")?.position).toBe(0);
    expect(byId.get("c1")?.position).toBe(1);
  });

  test("a concept dropped from the new proposal is removed; a new one is added untouched", () => {
    const { reg, db } = setup();
    for (const c of ["c2", "c3"]) reg.upsertConcept(c, c, "trk", [], "sess", false);
    reg.proposeSyllabus("trk", ["c1", "c2"], "sess", false);
    reg.ratifySyllabus("trk", ["c1", "c2"]);
    // The done gate needs attempt evidence on c1 (mint-before-done, ADR-0005).
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.record(attempt("i1", "a1", true), "sess");
    expect(reg.progressSyllabus("trk", "c1", "done").ok).toBe(true);

    // Drop c2, add c3.
    reg.proposeSyllabus("trk", ["c1", "c3"], "sess", false);
    const after = entries(db);
    const ids = after.map((e) => e.concept_id);
    expect(ids).toEqual(["c1", "c3"]);
    const byId = new Map(after.map((e) => [e.concept_id, e]));
    // c1 survives with its consent and progress; c3 enters fresh and unratified.
    expect(byId.get("c1")?.ratified).toBe(1);
    expect(byId.get("c1")?.status).toBe("done");
    expect(byId.get("c3")?.ratified).toBe(0);
    expect(byId.get("c3")?.status).toBe("untouched");
  });
});

describe("mastery — zero evidence reads as unexplored, never zero/failing (plans/11 §2)", () => {
  test("a concept with no items at all is unexplored (undefined mastery, coverage 0)", () => {
    const { reg } = setup();
    const m = reg.mastery("c1");
    expect(m.coverage).toBe(0);
    expect(m.retention).toBeUndefined();
    expect(m.mastery).toBeUndefined();
  });

  test("a concept with scheduled items but zero attempts is still unexplored", () => {
    const { reg } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "kept");
    reg.schedule("i1");
    // Scheduled but never attempted — no evidence, so mastery stays undefined, not 0.
    const m = reg.mastery("c1");
    expect(m.retention).toBeUndefined();
    expect(m.mastery).toBeUndefined();
  });

  test("an unknown concept is unexplored, never a crash", () => {
    const { reg } = setup();
    const m = reg.mastery("does_not_exist");
    expect(m.mastery).toBeUndefined();
  });

  test("once a single item is attempted, mastery becomes a real number (evidence appears)", () => {
    const { reg, clock } = setup();
    reg.openActivity("a1", "sess", "quiz");
    proposeItem(reg, "i1", "a1");
    reg.ratify("i1", "kept");
    reg.schedule("i1");
    clock.advance(DAY);
    reg.record(attempt("i1", "a1", true), "sess");
    const m = reg.mastery("c1", clock());
    expect(m.mastery).toBeGreaterThan(0);
    expect(m.coverage).toBeCloseTo(1 / 3, 5);
  });
});

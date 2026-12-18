import { describe, expect, test } from "bun:test";
import { Dispatch, openDb, Registrar } from "../src/index";
import { harness, seedScheduled } from "./conductor-helpers";
import { recordSampleSession, req } from "./helpers";

// v0.5 DATA-OWNERSHIP (own your data, local-first): forgetTrack deletes a Track and everything under it,
// and exportState returns the durable rows for a JSONL backup. A destructive op must be SAFE — a missing
// Track is a structured Refusal (never a throw), an unrelated Track is untouched, and the journal rows
// (no FK cascade) are deleted explicitly BEFORE the Track's sessions are cascaded away.

describe("registrar.forgetTrack — cascade + explicit journal delete + scoping", () => {
  test("removes the Track's concepts, items, and sessions, returning the counts", () => {
    const h = harness();
    seedScheduled(h.reg, "s1", "c1"); // proposes/ratifies/schedules one Item linked to c1 under trk
    expect(h.reg.trackExists("trk")).toBe(true);

    const r = h.reg.forgetTrack("trk");
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("unreachable");
    expect(r.value).toEqual({ concepts: 1, items: 1, sessions: 1 });

    // The Track and everything under it are gone (cascade).
    expect(h.reg.trackExists("trk")).toBe(false);
    expect(h.db.query("SELECT COUNT(*) AS n FROM concepts").get()).toEqual({ n: 0 });
    expect(h.db.query("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 0 });
    expect(h.db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
    expect(h.db.query("SELECT COUNT(*) AS n FROM grade_reports").get()).toEqual({ n: 0 });
    expect(h.db.query("SELECT COUNT(*) AS n FROM episodes").get()).toEqual({ n: 0 });
  });

  test("a non-existent Track refuses (structured Refusal, never a throw)", () => {
    const h = harness();
    const r = h.reg.forgetTrack("track:ghost");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.refusal.refused).toBe("forgetTrack");
    expect(r.refusal.reason).toContain("does not exist");
  });

  test("an unrelated Track is left completely untouched (scoping)", () => {
    const clock = () => 1_000_000;
    const db = openDb(":memory:");
    const reg = new Registrar(db, clock);
    // Two independent Tracks, each with its own concept + scheduled Item + session.
    reg.openTrack("trkA", "Rust", "sa", false);
    reg.openSession("sa", "trkA", false);
    reg.openActivity("aA", "sa", "lesson");
    seedItem(reg, "iA", "cA", "trkA", "sa", "aA");
    reg.openTrack("trkB", "Go", "sb", false);
    reg.openSession("sb", "trkB", false);
    reg.openActivity("aB", "sb", "lesson");
    seedItem(reg, "iB", "cB", "trkB", "sb", "aB");

    const r = reg.forgetTrack("trkA");
    expect(r.ok).toBe(true);

    // trkA gone; trkB and ALL its rows survive.
    expect(reg.trackExists("trkA")).toBe(false);
    expect(reg.trackExists("trkB")).toBe(true);
    expect(db.query("SELECT id FROM concepts").all()).toEqual([{ id: "cB" }]);
    expect(db.query("SELECT id FROM items").all()).toEqual([{ id: "iB" }]);
    expect(db.query("SELECT id FROM sessions").all()).toEqual([{ id: "sb" }]);
  });
});

describe("forgetTrack deletes the journal rows the cascade cannot reach", () => {
  test("the Track's session journal rows are removed, an unrelated Track's are kept", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    // Two full sessions driven through Dispatch so each writes real journal rows.
    recordSampleSession(d, "keep-sess"); // track fix-trk
    // A second Track + session to forget.
    let t = 2_000_000;
    let n = 0;
    const next = () => {
      t += 1000;
      return t;
    };
    const call = (method: string, params: unknown) =>
      d.handle(req(method, params, next(), `gone-${n++}`, "gone-sess"));
    call("openTrack", { id: "gone-trk", topic: "Go", session: "gone-sess" });
    call("openSession", { id: "gone-sess", track: "gone-trk" });
    call("closeSession", { session: "gone-sess" });

    // Both sessions have journal rows before the forget.
    expect(journalCount(db, "gone-sess")).toBeGreaterThan(0);
    expect(journalCount(db, "keep-sess")).toBeGreaterThan(0);

    // Forget through the Dispatch route (the real client seam): forgetTrack returns ok with counts.
    // Journal the forget call under a NEUTRAL session ("forget-op") so the assertion below measures the
    // sessions' own rows, not the forget request itself (which would otherwise re-add a gone-sess row).
    const res = d.handle(req("forgetTrack", { track: "gone-trk" }, t + 1000, "fop-0", "forget-op"));
    expect(res.result.outcome).toBe("ok");

    // The forgotten Track's journal rows are gone (no FK cascade — deleted explicitly); the
    // unrelated Track's journal rows are untouched.
    expect(journalCount(db, "gone-sess")).toBe(0);
    expect(journalCount(db, "keep-sess")).toBeGreaterThan(0);
  });
});

describe("registrar.exportState — durable rows for the JSONL backup", () => {
  test("returns Tracks, Concepts, scheduled Items, and grade_reports", () => {
    const h = harness();
    seedScheduled(h.reg, "s1", "c1");
    // One graded attempt so there is a grade_report to export.
    h.reg.record(
      {
        kind: "attempted",
        item: "s1",
        activity: "a1",
        response: "a",
        outcome: { adapter: "deterministic", correct: true },
        hintsUsed: 0,
        context: "lesson",
      },
      "sess",
    );

    const out = h.reg.exportState();
    expect(out.tracks).toEqual([{ id: "trk", topic: "Rust", subject: null }]);
    expect(out.concepts).toEqual([{ id: "c1", track: "trk", label: "c1" }]);
    expect(out.items.map((i) => i.id)).toEqual(["s1"]);
    expect(out.items[0]?.fsrs).toBeDefined();
    expect(out.grades.length).toBe(1);
    expect(out.grades[0]).toMatchObject({ item: "s1", fsrsGrade: "good" });
  });

  test("track scoping selects only the requested Track's rows", () => {
    const h = harness();
    seedScheduled(h.reg, "s1", "c1");
    h.reg.openTrack("trk2", "Go", "sess", false);
    h.reg.openSession("sess2", "trk2", false);
    h.reg.openActivity("a2", "sess2", "lesson");
    seedItem(h.reg, "s2", "c2", "trk2", "sess2", "a2");

    const a = h.reg.exportState("trk");
    expect(a.tracks.map((t) => t.id)).toEqual(["trk"]);
    expect(a.concepts.map((c) => c.id)).toEqual(["c1"]);
    expect(a.items.map((i) => i.id)).toEqual(["s1"]);

    const b = h.reg.exportState("trk2");
    expect(b.concepts.map((c) => c.id)).toEqual(["c2"]);
    expect(b.items.map((i) => i.id)).toEqual(["s2"]);
  });

  test("an empty (missing) Track exports empty arrays — never a crash", () => {
    const h = harness();
    const out = h.reg.exportState("track:ghost");
    expect(out).toEqual({
      subjects: [],
      tracks: [],
      concepts: [],
      items: [],
      grades: [],
      exchanges: [],
    });
  });

  test("ALL items (even un-scheduled) are exported and counted — durable backup, honest forget count", () => {
    const h = harness();
    seedScheduled(h.reg, "s1", "c1"); // a scheduled Item
    // A proposed-but-never-scheduled Item under the SAME Track/session: the OLD scheduled-only export
    // dropped it (and forget would then delete it), so the backup AND the dry-run count must include it.
    const proposed = h.reg.propose(
      {
        id: "u1",
        graderType: "deterministic",
        prompt: "unscheduled?",
        body: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
        hints: [
          { level: 1, text: "h1" },
          { level: 2, text: "h2" },
          { level: 3, text: "h3" },
        ],
        artifactRef: { artifact: "prefab", name: "quiz", props: {} },
        conceptLinks: ["c1"],
        activityId: "a1",
      },
      "sess",
      false,
    );
    expect(proposed.ok).toBe(true);

    expect(
      h.reg
        .exportState("trk")
        .items.map((i) => i.id)
        .sort(),
    ).toEqual(["s1", "u1"]);
    // The dry-run count (countTrack) and the real delete (forgetTrack) agree, and both include u1.
    const count = h.reg.countTrack("trk");
    expect(count.ok ? count.value.items : -1).toBe(2);
    const forgotten = h.reg.forgetTrack("trk");
    expect(forgotten.ok ? forgotten.value.items : -1).toBe(2);
  });
});

function journalCount(db: ReturnType<typeof openDb>, session: string): number {
  return (
    db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM journal WHERE session_id = ?")
      .get(session)?.n ?? 0
  );
}

// Propose → ratify → schedule one Item under an explicit Track/session/activity (the harness's
// seedScheduled hardcodes trk/sess/a1, so this is the multi-Track variant).
function seedItem(
  reg: Registrar,
  item: string,
  concept: string,
  track: string,
  session: string,
  activity: string,
): void {
  reg.upsertConcept(concept, concept, track, [], session, false);
  const proposed = reg.propose(
    {
      id: item,
      graderType: "deterministic",
      prompt: `prompt-${item}`,
      body: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
      hints: [
        { level: 1, text: "h1" },
        { level: 2, text: "h2" },
        { level: 3, text: "h3" },
      ],
      artifactRef: { artifact: "prefab", name: "quiz", props: {} },
      conceptLinks: [concept],
      activityId: activity,
    },
    session,
    false,
  );
  if (!proposed.ok) throw new Error(`seed propose failed: ${proposed.refusal.reason}`);
  if (!reg.ratify(item, "kept").ok) throw new Error("seed ratify failed");
  if (!reg.schedule(item).ok) throw new Error("seed schedule failed");
}

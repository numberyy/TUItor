import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dispatch, openDb } from "../src/index";
import { freeQuestion, PLAN, recordLessonSession, req } from "./helpers";

// Own your data (local-first): forgetTrack deletes a Track and everything under it. A destructive op
// must be SAFE — a missing Track is a structured Refusal (never a throw), and an unrelated Track is
// untouched. It must also be TRUE: no copy of the learner's words stays in the database file.

const count = (db: ReturnType<typeof openDb>, sql: string, ...args: string[]) =>
  db.query<{ n: number }, string[]>(sql).get(...args)?.n ?? 0;

// Two Tracks: the recorded lesson (track:bs, session lesson-fix) and a second one to forget.
function twoTracks() {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  recordLessonSession(d, "keep-sess");
  d.disposeSandbox();
  d.handle(
    req(
      "learnTrack",
      { track: "gone", topic: "Go", session: "gone-sess" },
      9_000,
      "g0",
      "gone-sess",
      "renderer",
    ),
  );
  d.handle(req("closeSession", { session: "gone-sess" }, 9_001, "g1", "gone-sess", "renderer"));
  return { db, d };
}

describe("forgetTrack", () => {
  test("the dry run counts what the forget then removes: concepts, turns, sessions", () => {
    const { db, d } = twoTracks();
    const dry = d.handle(req("countTrack", { track: "track:bs" }, 10_000, "f0"));
    const done = d.handle(req("forgetTrack", { track: "track:bs" }, 10_001, "f1"));
    expect(dry.result).toEqual({ outcome: "ok", value: { concepts: 4, turns: 4, sessions: 1 } });
    expect(done.result).toEqual(dry.result);
    for (const table of ["concepts", "turns", "sessions"]) {
      expect(count(db, `SELECT COUNT(*) AS n FROM ${table} WHERE track_id = ?`, "track:bs")).toBe(
        0,
      );
    }
  });

  test("the Track's journal rows go, an unrelated Track and its rows stay", () => {
    const { db, d } = twoTracks();
    const journal = (s: string) =>
      count(db, "SELECT COUNT(*) AS n FROM journal WHERE session_id = ?", s);
    expect(journal("gone-sess")).toBeGreaterThan(0);
    const kept = journal("keep-sess");
    expect(d.handle(req("forgetTrack", { track: "gone" }, 10_000, "f0")).result.outcome).toBe("ok");
    expect(journal("gone-sess")).toBe(0);
    expect(journal("keep-sess")).toBe(kept);
    expect(db.query("SELECT id FROM tracks").all()).toEqual([{ id: "track:bs" }]);
    expect(count(db, "SELECT COUNT(*) AS n FROM turns WHERE track_id = ?", "track:bs")).toBe(4);
  });

  // A window that was open on the course during the forget can still send calls for it.
  test("a late call for the forgotten Track writes no journal row with its name", () => {
    const { db, d } = twoTracks();
    d.handle(req("forgetTrack", { track: "gone" }, 10_000, "f0"));
    const late = d.handle(req("openSession", { id: "late", track: "gone" }, 10_001, "f1", "late"));
    expect(late.result.outcome).toBe("refusal");
    const answer = { kind: "text", text: "my words", turn: 1 };
    d.handle(req("answer", answer, 10_002, "f2", "gone-sess", "renderer"));
    expect(count(db, "SELECT COUNT(*) AS n FROM journal WHERE request LIKE '%gone%'")).toBe(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM journal WHERE request LIKE '%my words%'")).toBe(0);
  });

  test("nothing of the Track stays in the database file or its WAL, and a second forget adds nothing", () => {
    const MARK = "zebramark";
    const dir = mkdtempSync(join(tmpdir(), "tuitor-forget-"));
    const path = join(dir, "tuitor.db");
    const db = openDb(path);
    const d = new Dispatch(db);
    let t = 1_000;
    const call = (
      method: string,
      params: unknown,
      session?: string,
      caller: "agent" | "renderer" = "renderer",
    ) => {
      t += 10;
      return d.handle(req(method, params, t, `c${t}`, session, caller)).result;
    };
    const track = `track:${MARK}`;
    const lesson = (id: string, session: string, mark: string) => {
      call(
        "learnTrack",
        {
          track: id,
          topic: `${mark} topic`,
          session,
          sources: [{ path: `${mark}.py`, language: "python", content: `x = "${mark}_source"` }],
        },
        session,
      );
      const question = { ...freeQuestion("halving"), text: `${mark} q`, modelAnswer: `${mark} a` };
      call("tutorTurn", { turn: 1, plan: PLAN, question }, session, "agent");
      call("answer", { kind: "text", text: `${mark} reply`, turn: 1 }, session);
      const next = { ...freeQuestion("bounds"), text: `${mark} q2` };
      call(
        "tutorTurn",
        {
          turn: 2,
          grade: {
            verdict: "correct",
            evidence: { matched: ["states the core rule"], missing: [], quote: `${mark} reply` },
          },
          question: next,
        },
        session,
        "agent",
      );
    };
    const copies = () =>
      [path, `${path}-wal`].map((f) => readFileSync(f, "latin1").split(MARK).length - 1);
    try {
      lesson(track, "gone", MARK);
      lesson("track:keep", "keep", "kept");
      // The reads with no session, and a review sitting that belongs to another Track.
      t += 60 * 86_400_000;
      call("tracks", {});
      call("skillMap", { track });
      call("dueCards", {});
      call("openSession", { id: "review", track: "track:keep" }, "review");
      call("dueCards", {}, "review");
      const reply = { kind: "text", text: `${MARK} in a review` };
      expect(call("reviewCard", { track, card: 1, reply, self: "correct" }, "review").outcome).toBe(
        "ok",
      );
      call("countTrack", { track });
      expect(copies()).not.toEqual([0, 0]);

      expect(call("forgetTrack", { track }).outcome).toBe("ok");
      expect(copies()).toEqual([0, 0]);
      expect(call("forgetTrack", { track }).outcome).toBe("refusal");
      expect(copies()).toEqual([0, 0]);
      expect(readFileSync(path, "latin1")).toContain("kept reply");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

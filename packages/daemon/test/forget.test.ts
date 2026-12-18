import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "../src/index";
import { recordLessonSession, req } from "./helpers";

// Own your data (local-first): forgetTrack deletes a Track and everything under it. A destructive op
// must be SAFE — a missing Track is a structured Refusal (never a throw), an unrelated Track is
// untouched, and the journal rows (no FK cascade) are deleted explicitly.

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

  test("a non-existent Track refuses (structured Refusal, never a throw)", () => {
    const { d } = twoTracks();
    for (const method of ["forgetTrack", "countTrack"]) {
      const r = d.handle(req(method, { track: "ghost" }, 10_000, "f0"));
      expect(r.result.outcome).toBe("refusal");
      if (r.result.outcome === "refusal")
        expect(r.result.refusal.reason).toContain("does not exist");
    }
  });

  test("the Track's journal rows go, an unrelated Track and its rows stay", () => {
    const { db, d } = twoTracks();
    const journal = (s: string) =>
      count(db, "SELECT COUNT(*) AS n FROM journal WHERE session_id = ?", s);
    expect(journal("gone-sess")).toBeGreaterThan(0);
    const kept = journal("keep-sess");
    // Journaled under no session, so the forget request itself adds no row to either session.
    expect(d.handle(req("forgetTrack", { track: "gone" }, 10_000, "f0")).result.outcome).toBe("ok");
    expect(journal("gone-sess")).toBe(0);
    expect(journal("keep-sess")).toBe(kept);
    expect(db.query("SELECT id FROM tracks").all()).toEqual([{ id: "track:bs" }]);
    expect(count(db, "SELECT COUNT(*) AS n FROM turns WHERE track_id = ?", "track:bs")).toBe(4);
  });
});

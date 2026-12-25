import { Database } from "bun:sqlite";
import { existsSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

// The SQLite schema (spec 12 Phase 3), versioned migrations from 1. Foreign keys with real cascades,
// so `tuitor forget <track>` is a true DELETE, never a tombstone (local-first: the learner owns
// deletion).
//
// A data dir from before the Socratic loop holds a database of the older generation (its `items`
// table marks it). The daemon does not migrate it: archiveOldGeneration moves it aside at startup and
// a fresh database begins.

// The file name the older-generation database is kept under, beside the new one.
export const OLD_GENERATION_FILE = "tuitor-2026-07.db";

const MIGRATIONS: { id: number; up: string }[] = [
  {
    id: 1,
    up: `
      -- A course. target_level is the level the Socratic loop aims for (4; 5 with --mastery).
      CREATE TABLE tracks (
        id           TEXT PRIMARY KEY,
        topic        TEXT NOT NULL,
        created_ms   INTEGER NOT NULL,
        target_level INTEGER NOT NULL DEFAULT 4
      );

      -- One sitting. posture: 'teach' (tuitor learn, the Socratic loop) or 'answer' (tuitor ask, a
      -- plain chat that records nothing). A review sitting also opens under a Track.
      CREATE TABLE sessions (
        id         TEXT PRIMARY KEY,
        track_id   TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        posture    TEXT NOT NULL DEFAULT 'teach',
        opened_ms  INTEGER NOT NULL,
        closed_ms  INTEGER
      );

      -- A subskill of a Track's plan. The id is '<track>/<key>', so the short keys the model uses
      -- cannot collide across Tracks.
      CREATE TABLE concepts (
        id        TEXT PRIMARY KEY,
        track_id  TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        label     TEXT NOT NULL
      );

      -- The Socratic turn loop (spec 12 §6). One row per question: the question, the learner's reply
      -- and the verdict on it (a graded row is a Check). Phase, levels and the explain allowance are
      -- derived from these rows (turn-rules.ts), never stored. n counts the Track's turns across
      -- Sessions, so a stale or doubled model turn is refused by number. The plan (JSON) is set on
      -- turn 1 only and never changes.
      --
      -- A card is a row with an FSRS state: an unprompted Check on a question the tutor asked. The app
      -- asks a card again as a new row that names it in retest_of: a re-test in the lesson (phase
      -- teach) or a review (phase review, outside the lesson). That row's grade reschedules the card.
      CREATE TABLE turns (
        track_id      TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        n             INTEGER NOT NULL,
        session_id    TEXT NOT NULL,
        phase         TEXT NOT NULL,
        concept_id    TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
        plan          TEXT,
        question      TEXT NOT NULL,
        explain       TEXT,
        asked_ms      INTEGER NOT NULL,
        reply         TEXT,
        replied_ms    INTEGER,
        verdict       TEXT,
        misconception TEXT,
        retest_of     INTEGER,
        fsrs          TEXT,
        due_ms        INTEGER,
        PRIMARY KEY (track_id, n)
      );
      CREATE INDEX idx_turns_due ON turns (due_ms) WHERE due_ms IS NOT NULL;

      -- The journal (doc 6 §3): every Dispatch round-trip, full envelopes both directions, caller
      -- identity, timing from the injected clock. Recorded sessions replay for verification.
      -- Rotation thins old rows by nulling the response. session_id is a plain partition key, NOT a
      -- foreign key: a session's first calls are journaled before the session row exists, so an FK
      -- would block the recording. tuitor forget deletes each journal row that names its Track.
      CREATE TABLE journal (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT,
        recorded_ms INTEGER NOT NULL,
        caller      TEXT NOT NULL,
        method      TEXT NOT NULL,
        request     TEXT NOT NULL,
        response    TEXT
      );
    `,
  },
  {
    id: 2,
    up: `
      -- The learner's code for an open code question, kept when they quit. Its reply clears it.
      ALTER TABLE turns ADD COLUMN draft TEXT;
    `,
  },
  {
    id: 3,
    up: `
      -- How many steps of the question's solution the learner opened before they replied.
      ALTER TABLE turns ADD COLUMN steps_seen INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 4,
    up: `
      -- Source files attached to a code-grounded course (\`--file\`, \`--dir\`, \`--diff\`).
      -- Deleted with the Track via ON DELETE CASCADE.
      CREATE TABLE IF NOT EXISTS track_sources (
        track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        path     TEXT NOT NULL,
        language TEXT NOT NULL,
        content  TEXT NOT NULL,
        PRIMARY KEY (track_id, path)
      );
    `,
  },
  {
    id: 5,
    up: `
      -- Optional learner-selected concept focus for a Track.
      -- Deleted with the Track via ON DELETE CASCADE.
      CREATE TABLE IF NOT EXISTS track_focus (
        track_id    TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
        concept_key TEXT NOT NULL
      );

      -- Records non-destructive \`? <question>\` side clarifications asked while a turn was open so
      -- the daemon counts that turn's answer as prompted (same mastery rule as explain / steps).
      CREATE TABLE IF NOT EXISTS turn_side_help (
        track_id TEXT NOT NULL,
        turn_n   INTEGER NOT NULL,
        count    INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (track_id, turn_n),
        FOREIGN KEY (track_id, turn_n) REFERENCES turns(track_id, n) ON DELETE CASCADE
      );
    `,
  },
  {
    id: 6,
    up: `
      -- Additive Learner Profile, preferences, background anchors, prerequisite edges,
      -- in-place clarifications, pure Teach turns, rubrics/evidence, and queued steering notes
      -- (Spec 20 PR 1). Zero breaking changes to existing tracks, turns, or review cards.
      CREATE TABLE IF NOT EXISTS preferences (
        id            TEXT PRIMARY KEY,
        scope         TEXT NOT NULL,
        rule          TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS profile_anchors (
        id            TEXT PRIMARY KEY,
        domain        TEXT NOT NULL,
        summary       TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS concept_edges (
        track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        from_key TEXT NOT NULL,
        to_key   TEXT NOT NULL,
        kind     TEXT NOT NULL,
        PRIMARY KEY (track_id, from_key, to_key, kind)
      );

      CREATE TABLE IF NOT EXISTS turn_clarifications (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id   TEXT NOT NULL,
        turn_n     INTEGER NOT NULL,
        question   TEXT NOT NULL,
        answer     TEXT NOT NULL,
        picture    TEXT,
        created_ms INTEGER NOT NULL,
        FOREIGN KEY (track_id, turn_n) REFERENCES turns(track_id, n) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS session_notes (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        text       TEXT NOT NULL,
        created_ms INTEGER NOT NULL
      );

      ALTER TABLE tracks ADD COLUMN completed_ms INTEGER;
      ALTER TABLE turns ADD COLUMN explain_concept TEXT;
      ALTER TABLE turns ADD COLUMN explain_picture TEXT;
      ALTER TABLE turns ADD COLUMN turn_kind TEXT NOT NULL DEFAULT 'check';
      ALTER TABLE turns ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
      ALTER TABLE turns ADD COLUMN grade_evidence TEXT;
    `,
  },
];

// If `path` holds an older-generation database, fold its WAL into the file and rename it to
// OLD_GENERATION_FILE, so openDb starts a fresh one. A no-op for a missing or current database. Run
// only while no other connection has the file open (the daemon's startup lock). An archive that
// already exists is never overwritten: that throws, and the daemon does not start.
export function archiveOldGeneration(path: string): void {
  if (!existsSync(path)) return;
  const old = openFile(path);
  const isOld =
    old
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'items'",
      )
      .get()?.n === 1;
  if (isOld) old.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  old.close();
  if (!isOld) return;
  const archive = join(dirname(path), OLD_GENERATION_FILE);
  if (existsSync(archive)) {
    throw new Error(
      `${path} is a database from before the Socratic loop, and ${archive} already exists: move one of them away, then start tuitord again`,
    );
  }
  renameSync(path, archive);
}

// Open the database file and read its schema, so a file that is not a database fails here too. The
// error names the file and what to check.
function openFile(path: string): Database {
  try {
    const db = new Database(path);
    db.query("SELECT COUNT(*) FROM sqlite_master").get();
    return db;
  } catch (e) {
    throw new Error(
      `cannot open ${path} (${(e as Error).message}). Your courses are in it: check that it is a file that you can read and write`,
    );
  }
}

export function openDb(path = ":memory:"): Database {
  const db = path === ":memory:" ? new Database(path) : openFile(path);
  db.exec("PRAGMA foreign_keys = ON;");
  // Deleted text is overwritten, not left in a free page of the file: a forget removes the words too.
  db.exec("PRAGMA secure_delete = ON;");
  if (path !== ":memory:") {
    // SQLite's journal_mode pragma does not throw when WAL is unavailable (e.g. on some
    // network/overlay filesystems) — it silently returns the mode it fell back to. Clean-
    // shutdown WAL checkpointing and crash recovery assume WAL is actually engaged, so read the
    // result back and fail loudly if the filesystem downgraded it, rather than running on a
    // silently different durability mode.
    const mode = db
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL;")
      .get()
      ?.journal_mode?.toLowerCase();
    if (mode !== "wal") {
      throw new Error(
        `journal_mode is ${mode ?? "unknown"}, not wal: this filesystem does not support WAL (${path})`,
      );
    }
  }
  migrate(db);
  return db;
}

function migrate(db: Database): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY);");
  const applied = new Set(
    db
      .query<{ id: number }, []>("SELECT id FROM schema_migrations")
      .all()
      .map((r) => r.id),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    db.transaction(() => {
      db.exec(m.up);
      db.query("INSERT INTO schema_migrations (id) VALUES (?)").run(m.id);
    })();
  }
}

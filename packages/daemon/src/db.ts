import { Database } from "bun:sqlite";

// SQLite schema v1 (roadmap/01 storage; plans/11). Versioned migrations from 0001.
// Foreign keys with real cascades so a future `tuitor forget <track>` is a true DELETE,
// never a tombstone (local-first: the learner owns deletion). Text-bearing tables carry
// a `birth_session` provenance column for taint (ADR-0020); numbers carry no taint.

const MIGRATIONS: { id: number; up: string }[] = [
  {
    id: 1,
    up: `
      CREATE TABLE tracks (
        id            TEXT PRIMARY KEY,
        topic         TEXT NOT NULL,
        created_ms    INTEGER NOT NULL,
        birth_session TEXT,
        tainted       INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE sessions (
        id          TEXT PRIMARY KEY,
        track_id    TEXT REFERENCES tracks(id) ON DELETE CASCADE,
        opened_ms   INTEGER NOT NULL,
        closed_ms   INTEGER,
        tainted     INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE episodes (
        id            TEXT PRIMARY KEY,
        session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        summary       TEXT NOT NULL DEFAULT '',
        birth_session TEXT NOT NULL,
        tainted       INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE activities (
        id          TEXT PRIMARY KEY,
        session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        episode_id  TEXT REFERENCES episodes(id) ON DELETE SET NULL,
        kind        TEXT NOT NULL,
        opened_ms   INTEGER NOT NULL,
        closed_ms   INTEGER
      );

      CREATE TABLE concepts (
        id            TEXT PRIMARY KEY,
        track_id      TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        label         TEXT NOT NULL,
        birth_session TEXT NOT NULL,
        tainted       INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE concept_edges (
        concept_id TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
        prereq_id  TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
        PRIMARY KEY (concept_id, prereq_id)
      );

      CREATE TABLE items (
        id            TEXT PRIMARY KEY,
        session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        activity_id   TEXT REFERENCES activities(id) ON DELETE SET NULL,
        episode_id    TEXT REFERENCES episodes(id) ON DELETE SET NULL,
        status        TEXT NOT NULL,
        content       TEXT NOT NULL,
        fsrs          TEXT,
        birth_session TEXT NOT NULL,
        tainted       INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE item_concepts (
        item_id    TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        concept_id TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
        PRIMARY KEY (item_id, concept_id)
      );

      CREATE TABLE grade_reports (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id     TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        activity_id TEXT REFERENCES activities(id) ON DELETE SET NULL,
        recorded_ms INTEGER NOT NULL,
        raw         TEXT NOT NULL,
        fsrs_grade  TEXT NOT NULL,
        scheduled   INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE syllabus_entries (
        track_id      TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        concept_id    TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
        position      INTEGER NOT NULL,
        status        TEXT NOT NULL DEFAULT 'untouched',
        ratified      INTEGER NOT NULL DEFAULT 0,
        birth_session TEXT NOT NULL,
        tainted       INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (track_id, concept_id)
      );

      CREATE TABLE misconceptions (
        track_id      TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        label         TEXT NOT NULL,
        description   TEXT NOT NULL DEFAULT '',
        birth_session TEXT NOT NULL,
        tainted       INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (track_id, label)
      );

      -- The Journal (ADR-0010): full request + response envelopes both directions, caller
      -- identity, timing from the injected clock. Recorded sessions are the integration
      -- suite via verification replay. Rotation thins old rows by nulling the response.
      -- session_id is a plain partition key, NOT a foreign key: a session's first calls
      -- (openTrack/openSession) are journaled before the session row exists, so an FK would
      -- block the recording. tuitor forget deletes a Track's journal rows explicitly.
      CREATE TABLE journal (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT,
        recorded_ms INTEGER NOT NULL,
        caller      TEXT NOT NULL,
        method      TEXT NOT NULL,
        request     TEXT NOT NULL,
        response    TEXT
      );

      -- Hint escalation state is server-side (ADR-0005): the highest level delivered
      -- per item, so nextHintLevel never trusts the caller.
      CREATE TABLE hint_state (
        item_id      TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
        max_level    INTEGER NOT NULL DEFAULT 0
      );

      -- Records that a prior attempt exists on an item, so mayReveal is server-side and
      -- never depends on a caller's claim (ADR-0005).
      CREATE TABLE item_attempts (
        item_id     TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        activity_id TEXT REFERENCES activities(id) ON DELETE SET NULL,
        attempted_ms INTEGER NOT NULL
      );
    `,
  },
  {
    id: 2,
    up: `
      -- The Conductor's judge-deferred queue (doc 6 §8): a judged-type Item answered in an
      -- offline review can't be graded without a model, so its raw response is queued here for
      -- grade-on-reconnect at the next agent-attached session. Persisted, not in-memory: the
      -- queue survives a daemon restart so nothing is ever dropped. Cleared explicitly on
      -- drain; cascades with its Item like every other text-bearing record.
      CREATE TABLE judge_deferred (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id     TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        session_id  TEXT NOT NULL,
        response    TEXT NOT NULL,
        deferred_ms INTEGER NOT NULL
      );
    `,
  },
  {
    id: 3,
    up: `
      -- Last-activity time per Session, the warm/cold resume clock (ADR-0013; doc 7 §1).
      -- Bumped by Dispatch on every session-bearing call from the injected clock — no ambient
      -- read — so "idle for this long" is measured against real activity, not just open time,
      -- and replays byte-stably. Seeded to opened_ms for rows that predate this column.
      ALTER TABLE sessions ADD COLUMN last_activity_ms INTEGER;
      UPDATE sessions SET last_activity_ms = opened_ms WHERE last_activity_ms IS NULL;
    `,
  },
  {
    id: 4,
    up: `
      -- The Episode log (doc 6 §1; CONTEXT: Episode). A Session maps to one Episode (1:1,
      -- the episodes row born when the Session opens). Episode moments are the diary entries
      -- appended for pedagogically meaningful Signals (item proposed, attempted, hint taken,
      -- revealed, ratified); every Item anchors to exactly one moment (CONTEXT). Text-bearing,
      -- so it carries birth_session provenance for taint (ADR-0020). Cascades with its Episode.
      -- No retrieval features in v0.1 (those are v0.4) — this is the durable log only.
      CREATE TABLE episode_moments (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        episode_id    TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        session_id    TEXT NOT NULL,
        kind          TEXT NOT NULL,
        item_id       TEXT REFERENCES items(id) ON DELETE SET NULL,
        recorded_ms   INTEGER NOT NULL,
        birth_session TEXT NOT NULL,
        tainted       INTEGER NOT NULL DEFAULT 0
      );
    `,
  },
  {
    id: 5,
    up: `
      -- The judge's defer-to-learner notes (v0.2; prerequisites §3). When the daemon judge grades
      -- a deferred explain-back BELOW the rubric's confidence floor, it does not grade — it writes
      -- its rationale + misconception tags onto the queue row and leaves the row for the learner to
      -- self-grade (a guessing judge corrupts months of scheduling, plans/08). The notes column is
      -- the JSON JudgeNotes; non-NULL marks a row already judged-but-deferred, so judgeNext never
      -- re-serves it. The rationale/misconception text is text-bearing (ADR-0020), so the row carries
      -- the graded session's tainted provenance — reading the notes out propagates taint.
      ALTER TABLE judge_deferred ADD COLUMN notes TEXT;
      ALTER TABLE judge_deferred ADD COLUMN tainted INTEGER NOT NULL DEFAULT 0;
      -- The Activity the attempt belonged to, carried so the eventual judged (or self) grade records
      -- against a real Activity (the grade_reports/item_attempts activity FK). ON DELETE SET NULL —
      -- a grade may land after the Activity closed. No FK declared here to keep the migration simple;
      -- the grade path passes it straight to record(), which is where the FK is enforced.
      ALTER TABLE judge_deferred ADD COLUMN activity_id TEXT;
    `,
  },
];

export function openDb(path = ":memory:"): Database {
  const db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON;");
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

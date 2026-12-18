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
  {
    id: 6,
    up: `
      -- The component library (v0.3 prereqs §5; ADR-0014/0019). The four-rung trust ladder is a
      -- stored state machine: quarantined → approved → blessed → installed. id is name@version, so a
      -- new version of a component is a distinct row (the source-diff review at bless is per row).
      -- source + manifest are text-bearing, so the row carries birth_session/tainted provenance the
      -- taint gate reads (ADR-0020). snapshot is the cells thumbnail captured at bless (NULL below
      -- blessed). blessed_ms is the injected-clock stamp set at the bless ceremony. The usage/crash
      -- counters live in component_stats, NOT here (plans/09: counters are library DB, not manifest).
      CREATE TABLE components (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        version       TEXT NOT NULL,
        rung          TEXT NOT NULL DEFAULT 'quarantined',
        source        TEXT NOT NULL,
        manifest      TEXT NOT NULL,
        snapshot      TEXT,
        birth_session TEXT NOT NULL,
        tainted       INTEGER NOT NULL DEFAULT 0,
        blessed_ms    INTEGER
      );

      -- Per-component counters (plans/09): usage_count drives the reuse metric in tuitor stats,
      -- crash_count drives blessed→approved demotion past a threshold. Separate row so the immutable
      -- component text and the mutable counters never share a write. Cascades with its component.
      CREATE TABLE component_stats (
        component_id TEXT PRIMARY KEY REFERENCES components(id) ON DELETE CASCADE,
        usage_count  INTEGER NOT NULL DEFAULT 0,
        crash_count  INTEGER NOT NULL DEFAULT 0,
        last_used_ms INTEGER
      );

      -- The admission audit (v0.3 prereqs §1/§5): one row per admission-gate run, so a bless
      -- decision (and a demotion) leaves a durable trail. verdict is 'pass'|'fail'; detail names
      -- the gate that failed. source is the exact component source the gates ran against (M2): the
      -- render-dependent gates run in a LIVE session (renderer connected) and store their verdict
      -- here, then bless VERIFIES this stored verdict against the component's current source
      -- (a stale pass against since-changed source cannot bless) -- no renderer is needed at bless
      -- time. Cascades with its component.
      CREATE TABLE component_admissions (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        component_id TEXT NOT NULL REFERENCES components(id) ON DELETE CASCADE,
        recorded_ms  INTEGER NOT NULL,
        verdict      TEXT NOT NULL,
        detail       TEXT NOT NULL DEFAULT '',
        source       TEXT NOT NULL DEFAULT ''
      );

      -- The vector-search table (v0.3 prereqs §5). Wired now, population DEFERRED: embedding an
      -- egress beyond the LLM API call would break local-first and needs its own ADR, so blessed-
      -- description search uses substring/FTS today and this table stays empty. Created only when the
      -- vec0 extension actually loaded (see loadVec) — a keyless/extension-less dev box skips it and
      -- the library degrades to substring search, never crashes. The CREATE is issued outside the
      -- migration (it needs the extension) and is idempotent, so the migration row stays pure schema.
    `,
  },
  {
    id: 7,
    up: `
      -- The Subject tier (v0.4; ADR-0022): a durable domain that groups the related Tracks a learner
      -- opens over time, so a new topic joins an existing Subject and a Track's lesson plan can read its
      -- sibling Tracks' Concepts/mastery (reuse prior learning, skip covered material, resurface decay).
      -- Concepts stay Track-scoped; cross-Track linking is a READ, not a shared Concept graph (ADR-0022).
      CREATE TABLE subjects (
        id         TEXT PRIMARY KEY,
        label      TEXT NOT NULL,
        created_ms INTEGER NOT NULL
      );
      -- A Track's Subject (nullable — an ungrouped Track is valid, so the tier never blocks a lesson).
      -- The FK is app-enforced (the Registrar only assigns an existing Subject), matching migration 5's
      -- convention of skipping an inline FK on an ALTER-added column. Subjects are not deleted in v0.4.
      ALTER TABLE tracks ADD COLUMN subject_id TEXT;
    `,
  },
  {
    id: 8,
    up: `
      -- The Concept an Episode moment is about (audit P0-1; pre-v1 audit §2c). The encode-before-test
      -- gate refuses a first interactive quiz mounted against a Concept with no prior ENCODING moment
      -- this session (scene/worked-example/flashcard) — premature retrieval, not retrieval practice.
      -- The gate reads "has this Concept been encoded this Episode" off these moments, so an encoding
      -- moment must record WHICH Concept it encoded. Nullable: pre-existing moment kinds (item_*,
      -- hint_taken, revealed) and a concept-less encoding moment carry NULL, so the column is purely
      -- additive and no backfill is needed. App-enforced FK (matches migration 5/7's ALTER convention).
      ALTER TABLE episode_moments ADD COLUMN concept_id TEXT;
    `,
  },
  {
    id: 9,
    up: `
      -- Persisted always-trust, per-source-path (ADR-0027 slice 3; owner decision: per-source-path
      -- like VS Code per-folder trust). When a learner answers "always trust this source" (or runs
      -- 'tuitor learn --trust <file>' and later opts to remember it), the absolute file path lands
      -- here, and the NEXT session that ingests the same path opens Trusted instead of Restricted.
      -- The default stays RESTRICTED: a path absent from this table is untrusted. Only the renderer
      -- caller writes it (a human act, route-gated) — a malicious file can never mark ITSELF trusted.
      -- No provenance/tainted column: this is the learner's own trust decision, not learner memory,
      -- so it carries no birth_session and propagates no restriction. 'tuitor trust --forget <path>'
      -- is a plain DELETE; the learner owns this list (local-first).
      CREATE TABLE trusted_sources (
        path       TEXT PRIMARY KEY,
        trusted_ms INTEGER NOT NULL
      );
    `,
  },
  {
    id: 10,
    up: `
      -- The outside-source path that Restricted a session, retained so the review-to-unlock pane can
      -- offer "approve & always trust this source" (ADR-0027 slice 4). When an ingest restricts the
      -- session it carries the absolute file path; the daemon stores it here so a later fresh-T3
      -- Refusal can push it to the pane, where approving persists it (per-source-path always-trust).
      -- Set once, with the FIRST restriction cause (restriction is sticky), and only for an ingestion
      -- cause — a paste/memory_out restriction has no single path, so the column stays NULL and the
      -- pane offers only the session-scoped approve. Nullable + purely additive; no backfill.
      ALTER TABLE sessions ADD COLUMN restriction_source_path TEXT;
    `,
  },
  {
    id: 11,
    up: `
      -- The extension install ledger (roadmap 06 "The installed rung"; ADR-0014/0019/0021). TRUST
      -- LIVES IN THIS TABLE, NOT THE FILESYSTEM: a row here means a human ran 'tuitor install <dir>'
      -- and vouched for the code (like bless), so startup re-registration reads already-installed
      -- rows from here and never promotes a dir it merely finds on disk. id is name@version (a new
      -- version is a distinct install, like the components table). manifest is the parsed
      -- ExtensionManifest stored as JSON data (no module ever executed to read it). source_path is the
      -- absolute install dir, kept so re-registration can resolve the contribution modules. installed_ms
      -- is the injected-clock stamp at the install ceremony (no ambient clock). enabled is RESERVED for
      -- a future enable/disable toggle (the loader already skips a disabled row; nothing flips it yet,
      -- so every installed extension is enabled today). The capability artifacts (graders, scene nodes,
      -- prefabs) live as 'installed'-rung rows in the components table (ext:<name>@<version>), stamped
      -- from this ledger at install time and re-registered from it at startup.
      CREATE TABLE extensions (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        version       TEXT NOT NULL,
        manifest      TEXT NOT NULL,
        source_path   TEXT NOT NULL,
        installed_ms  INTEGER NOT NULL,
        enabled       INTEGER NOT NULL DEFAULT 1
      );
    `,
  },
  {
    id: 12,
    up: `
      -- Component search epoch (live-dogfood: reuse-before-generate rarely fired because substring
      -- match missed obvious hits like "pendulum swing animation" → pendulum-swing-ascii). Search is
      -- now SQLite FTS5 over name + description + manifest keywords (tokenized, prefix-matched,
      -- bm25-ranked) — purely local, still NO embedding egress (local-first; the vec0 table from
      -- migration 6 stays empty until the embedding ADR). The components_fts virtual table itself is
      -- created OUTSIDE this migration (loadFts), for the same reason component_embeddings is: a
      -- CREATE that depends on the build's module set (FTS5 is a compile-time option) cannot be an
      -- unconditional migration step — a build without FTS5 degrades to the substring path, never
      -- crashes. What this migration DOES own: the rung index every search variant filters on
      -- (rung IN ('blessed','installed')), which until now was a full-table scan.
      CREATE INDEX idx_components_rung ON components (rung);
    `,
  },
  {
    id: 13,
    up: `
      -- The Socratic turn loop (spec 12 §6). One row per tutor turn: the question the model asked, the
      -- learner's reply, and the verdict on it (a graded row is a Check). Phase, levels and the explain
      -- allowance are derived from these rows (turn-rules.ts), never stored. n counts the Track's turns
      -- across Sessions, so a stale or doubled model turn is refused by number. The plan (JSON) is set
      -- on turn 1 only and never changes; an older Syllabus of the Track is left as it was. The plan,
      -- question, explain and reply are text that later sessions load, so the row carries provenance
      -- (ADR-0020): its asking session, and tainted if that session or the replying session was
      -- Restricted.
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
        tainted       INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (track_id, n)
      );
      -- The level the Track aims for (4; 5 with --mastery), and each Session's opening posture, so the
      -- agent and the renderer read them from the record instead of a one-shot wake.
      ALTER TABLE tracks ADD COLUMN target_level INTEGER NOT NULL DEFAULT 4;
      ALTER TABLE sessions ADD COLUMN posture TEXT NOT NULL DEFAULT 'teach';
    `,
  },
  {
    id: 14,
    up: `
      -- Checks become cards (spec 12 §6.5). A card is a turn row with an FSRS state: an unprompted
      -- Check on a question the tutor asked. The app asks a card again as a new row that names it in
      -- retest_of: a re-test in the lesson (phase teach) or a review (phase review, outside the
      -- lesson). That row's grade reschedules the card. phase now also takes final and review.
      ALTER TABLE turns ADD COLUMN retest_of INTEGER;
      ALTER TABLE turns ADD COLUMN fsrs TEXT;
      ALTER TABLE turns ADD COLUMN due_ms INTEGER;
      CREATE INDEX idx_turns_due ON turns (due_ms) WHERE due_ms IS NOT NULL;
    `,
  },
];

// Load the sqlite-vec extension and assert its ABI with SELECT vec_version() (v0.3 prereqs §5: a
// silent ABI failure is the research risk, so the assertion throws if the function is absent). But a
// keyless/extension-less dev box must NOT be a hard crash: if the extension cannot load, log the
// honesty note, leave vector search disabled, and keep the daemon up. Returns whether vec is live,
// so the component library degrades to substring/FTS search (population is deferred regardless —
// local-first, no embedding egress). When vec IS live, the (idempotent) component_embeddings vec0
// table is created here, outside the schema migration which cannot run an extension-dependent CREATE.
let vecDegradeLogged = false;
export function loadVec(db: Database): boolean {
  try {
    db.loadExtension("vec0");
  } catch {
    // Log the honesty note once per process — not once per Dispatch — so a test suite that stands up
    // many daemons does not flood, while the keyless/extension-less reality is still recorded.
    if (!vecDegradeLogged) {
      vecDegradeLogged = true;
      console.error(
        "[tuitord] sqlite-vec (vec0) could not load; vector search disabled, library falls back to text search (FTS5/substring — no embedding egress; local-first; population deferred regardless)",
      );
    }
    return false;
  }
  const v = db.query<{ v: string | null }, []>("SELECT vec_version() AS v").get()?.v;
  if (!v) {
    throw new Error(
      "vec0 loaded but vec_version() is empty: silent ABI failure (the sqlite-vec version is incompatible with this sqlite build)",
    );
  }
  db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS component_embeddings USING vec0(component_id TEXT PRIMARY KEY, embedding float[384]);",
  );
  return true;
}

// Ensure the components_fts FTS5 index exists (migration 12's note; live-dogfood: substring search
// missed "pendulum swing animation" → pendulum-swing-ascii, so reuse-before-generate rarely fired).
// FTS5 is a compile-time SQLite option — present in Bun's bundled build, but a custom
// setCustomSQLite() build may lack it — so this is a runtime probe like loadVec: the idempotent
// CREATE either succeeds (FTS live) or fails with SQLite's missing-module error (degrade to the
// substring path, honesty note logged once per process). ONLY that specific error degrades; any
// other failure (disk, corruption, bad SQL) rethrows — a real error is never swallowed as "no FTS".
// The CREATE lives here, outside the schema migration, for the same reason component_embeddings
// does: a module-dependent CREATE cannot be an unconditional migration step. Tokenizer: porter
// stemming over unicode61, so "swinging" finds "swings" and hyphenated names ("pendulum-swing-ascii")
// split into searchable words. Column sync/backfill is the ComponentLibrary's job (the single writer
// of the components table); id is UNINDEXED — it is the join key back to components, not match text.
let ftsDegradeLogged = false;
export function loadFts(db: Database): boolean {
  try {
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS components_fts USING fts5(
         id UNINDEXED, name, description, keywords,
         tokenize = 'porter unicode61'
       );`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/no such module/i.test(message)) throw err;
    // Log once per process, not once per library construction — mirrors loadVec's flood guard.
    if (!ftsDegradeLogged) {
      ftsDegradeLogged = true;
      console.error(
        "[tuitord] SQLite FTS5 unavailable in this build; component search falls back to substring matching over descriptions",
      );
    }
    return false;
  }
  return true;
}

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

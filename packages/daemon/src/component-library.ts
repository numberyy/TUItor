import type { Database } from "bun:sqlite";
import {
  type CellsDetail,
  type Component,
  Component as ComponentSchema,
  type Manifest,
  Manifest as ManifestSchema,
  type Rung,
} from "@tuitor/schemas";
import type { AdmissionDriver, AdmissionResult } from "./component-admission";
import { runAdmissionGates } from "./component-admission";
import { loadFts } from "./db";
import type { Clock } from "./registrar";

// The component library (CONTEXT: Trust ladder; v0.3 prereqs §5/§6; ADR-0014/0019). Owns the stored
// four-rung state machine, the reuse/crash counters, and the search the agent calls before generate.
// Lives in tuitord behind Dispatch, over the migration-6 tables. Promotion is ALWAYS a human act
// (ADR-0014): there is no bless/promote method the agent can reach — `bless` here is driven only by
// the CLI ceremony, and quarantined→approved is the renderer review-to-unlock (session-scoped, held
// in Dispatch, never persisted, ADR-0020). The clock is injected (ADR-0010): no ambient time.

// blessed→approved demotion fires past this many crashes (v0.3 prereqs §5). A blessed component that
// keeps crashing is no longer trustworthy enough to mount unreviewed in a Restricted session, so it drops
// a rung and leaves search until a human re-blesses it.
export const CRASH_DEMOTE_THRESHOLD = 3;

type ComponentRow = {
  id: string;
  name: string;
  version: string;
  rung: Rung;
  source: string;
  manifest: string;
  snapshot: string | null;
  birth_session: string;
  tainted: number;
  blessed_ms: number | null;
};

// A search hit (v0.3 prereqs §6): the agent's search_components returns mountable components
// (blessed/installed, plus this-or-earlier sessions' clean-origin quarantined work — see search())
// matched on their descriptions, NOT their source (get_component returns manifest+snapshot, never
// source by default). The shape mirrors the seam, carrying just what the agent reuses by — `rung`
// included, so the agent knows whether a hit is library-trusted or its own quarantined draft.
export type ComponentHit = {
  id: string;
  name: string;
  version: string;
  rung: Rung;
  description: string;
  snapshot?: CellsDetail;
};

// The searchable keywords a manifest carries BEYOND its one-sentence description: declared event
// names plus the authoring prompt (provenance.prompt) when present — "ANIMATE the pendulum SWINGING"
// in the birth prompt should find pendulum-swing-ascii even when the description is terser. Index
// text only: keywords are matched and ranked, never returned to the agent (a hit still carries just
// the description; the prompt stays inside the manifest, which get_component already returns whole).
function manifestKeywords(manifest: Manifest): string {
  return [...manifest.events.map((e) => e.name), manifest.provenance.prompt ?? ""].join(" ").trim();
}

function rowToComponent(row: ComponentRow): Component {
  return ComponentSchema.parse({
    id: row.id,
    name: row.name,
    version: row.version,
    rung: row.rung,
    source: row.source,
    manifest: JSON.parse(row.manifest),
    snapshot: row.snapshot ? JSON.parse(row.snapshot) : undefined,
    birthSession: row.birth_session,
    tainted: row.tainted === 1,
    blessedMs: row.blessed_ms ?? undefined,
  });
}

export class ComponentLibrary {
  // Whether the sqlite-vec extension loaded (db.ts loadVec). Embedding search is DEFERRED — no
  // embedding egress (local-first), the vec0 table stays empty and search is FTS5/substring over the
  // manifest's own text — so the library does not branch on this yet; it is accepted so the daemon can
  // hand the wired-but-off state through one seam, and so the embedding ADR has a single place to switch on.
  private readonly vecEnabled: boolean;
  // Whether the components_fts FTS5 index is live (db.ts loadFts — a runtime probe, since FTS5 is a
  // compile-time SQLite option). Injectable so tests can pin the substring fallback path; production
  // (Dispatch) passes nothing and the default probes the actual build once, at construction.
  private readonly ftsEnabled: boolean;
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    vecEnabled = false,
    ftsEnabled = loadFts(db),
  ) {
    this.vecEnabled = vecEnabled;
    this.ftsEnabled = ftsEnabled;
    // Backfill rows the index has not seen — components stored before the index existed (a DB from an
    // older build) or stored through a fallback-path library on this same DB. Idempotent by the NOT IN;
    // normally zero rows. Done here, not in loadFts: the library is the components table's only writer,
    // so keyword extraction (manifestKeywords) stays defined in exactly one place.
    if (this.ftsEnabled) {
      const missing = this.db
        .query<{ id: string; name: string; manifest: string }, []>(
          "SELECT id, name, manifest FROM components WHERE id NOT IN (SELECT id FROM components_fts)",
        )
        .all();
      for (const row of missing) {
        this.ftsInsert(row.id, row.name, ManifestSchema.parse(JSON.parse(row.manifest)));
      }
    }
  }

  // Whether vector search is live (false until the embedding ADR lands; db.ts loadVec degrades to this
  // on a box without the extension). The CLI/stats surface reads it to be honest that search is
  // lexical-only today. Reading it here also keeps the wired-but-off state from being dead.
  vectorSearchEnabled(): boolean {
    return this.vecEnabled;
  }

  // Whether search is running on the FTS5 index (ranked, tokenized) or the substring fallback — the
  // honesty companion to vectorSearchEnabled, for the stats/doctor surfaces and tests.
  ftsSearchEnabled(): boolean {
    return this.ftsEnabled;
  }

  // Store a freshly generated component at the quarantined rung (the agent authors; only a human
  // climbs the ladder). id is name@version; a re-store of the same id is rejected so a generated
  // component never silently clobbers a row a human may have already reviewed (re-author = bump the
  // version). The manifest is validated at the seam so a malformed manifest never reaches the DB.
  store(args: {
    name: string;
    version: string;
    source: string;
    manifest: Manifest;
    birthSession: string;
    tainted: boolean;
  }): Component {
    const id = `${args.name}@${args.version}`;
    if (this.get(id)) {
      throw new Error(`component ${id} already exists; bump the version to re-author`);
    }
    const manifest = ManifestSchema.parse(args.manifest);
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO components (id, name, version, rung, source, manifest, birth_session, tainted)
           VALUES (?, ?, ?, 'quarantined', ?, ?, ?, ?)`,
        )
        .run(
          id,
          args.name,
          args.version,
          args.source,
          JSON.stringify(manifest),
          args.birthSession,
          args.tainted ? 1 : 0,
        );
      this.db.query("INSERT INTO component_stats (component_id) VALUES (?)").run(id);
      // Index the row's search text in the same transaction, so the components table and its FTS
      // index never disagree. Skipped on the fallback path — the constructor backfill of a later
      // FTS-enabled library on the same DB picks the row up.
      if (this.ftsEnabled) this.ftsInsert(id, args.name, manifest);
    })();
    return this.get(id) as Component;
  }

  private ftsInsert(id: string, name: string, manifest: Manifest): void {
    this.db
      .query("INSERT INTO components_fts (id, name, description, keywords) VALUES (?, ?, ?, ?)")
      .run(id, name, manifest.description, manifestKeywords(manifest));
  }

  // The full stored component, source included — for the bless ceremony's source-diff review and the
  // mount restriction check (which needs the rung). The agent's get_component route returns manifest+snapshot
  // only (componentHit), never this; source crossing the agent seam is a separate, deliberate act.
  get(id: string): Component | undefined {
    const row = this.db
      .query<ComponentRow, [string]>("SELECT * FROM components WHERE id = ?")
      .get(id);
    return row ? rowToComponent(row) : undefined;
  }

  // The current rung of a component named by id, or undefined if the library has never seen it (a
  // fresh quarantined-but-unstored mount). The mount restriction check reads this to decide blessed→pass.
  rungOf(id: string): Rung | undefined {
    const row = this.db
      .query<{ rung: Rung }, [string]>("SELECT rung FROM components WHERE id = ?")
      .get(id);
    return row?.rung;
  }

  // Search mountable components (v0.3 prereqs §6). A tool PRECONDITION the agent calls
  // before generate (ADR-0005 posture), not a prompt habit. The match is LEXICAL and fully local:
  // SQLite FTS5 over name + description + manifest keywords, tokenized (porter stemming, so
  // "swinging" finds "swings"), prefix-matched, bm25-ranked — embedding search would be a new egress
  // (local-first → its own ADR), so the vec0 table is wired but population is deferred; FTS is the
  // mechanical stand-in that lets reuse-before-generate actually fire (live-dogfood: substring missed
  // "pendulum swing animation" → pendulum-swing-ascii, so the library never compounded).
  // On a build without FTS5 (loadFts probe) this degrades to the old description-substring path.
  //
  // WHICH RUNGS ARE VISIBLE — search must agree with what mount allows (live-dogfood: search
  // returned [] over 13 stored, mountable components, so the agent burned a generate + a Refusal
  // round-trip re-authoring what it already had):
  //   - blessed/installed: the human-reviewed library, mountable everywhere (Restricted included).
  //   - quarantined, CLEAN origin (tainted=0): mountable as-is in a Trusted session (the dispatch
  //     mount route attaches the stored row with no review gate), so hiding them from search while
  //     mount accepts them was incoherent — they are real reuse.
  //   - quarantined, TAINTED origin: EXCLUDED. Mounting one — even from a Trusted session — triggers
  //     the review-to-unlock gate (dispatch's tainted-origin branch, ADR-0020/0027): steering the
  //     agent into that human-in-the-loop friction is worse than a fresh generate, which at least
  //     produces code shaped by the current session's context.
  //   - approved: EXCLUDED. A PERSISTED approved rung only ever means demoted-for-crashing
  //     (blessed→approved past CRASH_DEMOTE_THRESHOLD; review-to-unlock approval is session-scoped
  //     in Dispatch, never stored) — steering the agent to a known-crashy component is anti-reuse.
  // Each hit carries its rung, so the agent can see whether it is reusing library-trusted code or
  // its own earlier quarantined work.
  //
  // Honesty + determinism: the query is trimmed, so an all-whitespace query IS the empty query and
  // lists the library (it never runs a bogus LIKE '%  %' that returns a misleading []); a query that
  // genuinely matches nothing returns [] on both paths; and every variant orders by TIER first
  // (blessed/installed before quarantined — reviewed code is the better reuse even on a weaker text
  // match), then within the tier by the path's relevance signal, with a full tiebreak down to id so
  // the same library always returns the same ordering (tier, then bm25 on the FTS path, then recency
  // of bless, then id; tier then blessed_ms recency then id elsewhere — quarantined rows have a NULL
  // blessed_ms, which sorts after every real stamp under DESC, so the id tiebreak decides there).
  search(query: string, limit = 20): ComponentHit[] {
    // The rung filter every variant shares (kept in one string so the three paths cannot drift):
    // library-trusted rungs, plus clean-origin quarantined — exactly what mount accepts un-gated.
    const rungFilter = `(rung IN ('blessed', 'installed') OR (rung = 'quarantined' AND tainted = 0))`;
    // Tier: 1 for the human-reviewed library, 0 for quarantined — ORDER BY tier DESC ranks
    // blessed/installed first, deterministically, regardless of text-match strength.
    const tier = `(rung IN ('blessed', 'installed'))`;
    const q = query.trim();
    let rows: ComponentRow[];
    if (q === "") {
      // An empty query lists the library: reviewed tiers first, newest bless first within them.
      rows = this.db
        .query<ComponentRow, [number]>(
          `SELECT * FROM components
           WHERE ${rungFilter}
           ORDER BY ${tier} DESC, blessed_ms DESC, id ASC
           LIMIT ?`,
        )
        .all(limit);
    } else if (this.ftsEnabled && /[A-Za-z0-9]/.test(q)) {
      // FTS path: each word becomes a quoted prefix term, OR-joined — a component matching ANY term
      // is a candidate, and bm25 ranks the ones matching MORE terms (and rarer terms) first, so a
      // partial-overlap query still surfaces the best reuse instead of returning nothing. Terms are
      // reduced to [A-Za-z0-9]+ runs and double-quoted, so learner-typed punctuation can never be
      // parsed as FTS5 query syntax. Column weights make a description hit outrank a name-only hit
      // and a name hit outrank a keywords-only hit (the description is the reuse contract — it is
      // what the agent sees in the ComponentHit; keywords are supporting signal). A punctuation-only
      // query has no terms and falls to the substring path below, which answers it honestly.
      // bm25 ranks WITHIN each tier (tier leads the ORDER BY): a reviewed component on a weaker
      // match still beats a quarantined one on a stronger match.
      const match = (q.match(/[A-Za-z0-9]+/g) ?? []).map((t) => `"${t}"*`).join(" OR ");
      rows = this.db
        .query<ComponentRow, [string, number]>(
          `SELECT c.*, bm25(components_fts, 0.0, 2.0, 3.0, 1.0) AS score
           FROM components_fts
           JOIN components c ON c.id = components_fts.id
           WHERE components_fts MATCH ?
             AND (c.rung IN ('blessed', 'installed') OR (c.rung = 'quarantined' AND c.tainted = 0))
           ORDER BY (c.rung IN ('blessed', 'installed')) DESC, score, c.blessed_ms DESC, c.id ASC
           LIMIT ?`,
        )
        .all(match, limit);
    } else {
      // Fallback path (no FTS5 in this build, or a query with no indexable term): case-insensitive
      // substring over the DESCRIPTION only (json_extract(manifest,'$.description')), not the whole
      // manifest JSON (m3): a query matching only a non-description field must not consume a LIMIT
      // slot and then be filtered out, which under-returned real description matches. The SQL
      // predicate is the same one the result reflects, so LIMIT counts exactly the description hits.
      rows = this.db
        .query<ComponentRow, [string, number]>(
          `SELECT * FROM components
           WHERE ${rungFilter}
             AND lower(json_extract(manifest, '$.description')) LIKE '%' || lower(?) || '%'
           ORDER BY ${tier} DESC, blessed_ms DESC, id ASC
           LIMIT ?`,
        )
        .all(q, limit);
    }
    return rows.map(rowToComponent).map((c) => ({
      id: c.id,
      name: c.name,
      version: c.version,
      rung: c.rung,
      description: c.manifest.description,
      ...(c.snapshot ? { snapshot: c.snapshot } : {}),
    }));
  }

  // Record one mount of a component (v0.3 prereqs §5): bump usage_count + last_used_ms. The reuse
  // metric (usage_count / sessions-since-bless) reads this; the library does not ship without it. A
  // no-op for an unknown id (a fresh quarantined component never stored is not a library mount).
  recordMount(id: string): void {
    this.db
      .query(
        "UPDATE component_stats SET usage_count = usage_count + 1, last_used_ms = ? WHERE component_id = ?",
      )
      .run(this.clock(), id);
  }

  // Record one crash of a component and demote blessed→approved past the threshold (v0.3 prereqs §5):
  // a blessed component that keeps crashing is no longer trustworthy unreviewed, so it drops to approved
  // (excluded from search; needs a human re-bless). Returns whether a demotion fired so Dispatch can
  // inform the agent via the next Digest. One transaction so the count and the rung never disagree.
  recordCrash(id: string): { demoted: boolean } {
    return this.db.transaction(() => {
      this.db
        .query("UPDATE component_stats SET crash_count = crash_count + 1 WHERE component_id = ?")
        .run(id);
      const stats = this.db
        .query<{ crash_count: number }, [string]>(
          "SELECT crash_count FROM component_stats WHERE component_id = ?",
        )
        .get(id);
      const row = this.db
        .query<{ rung: Rung }, [string]>("SELECT rung FROM components WHERE id = ?")
        .get(id);
      if (row?.rung === "blessed" && (stats?.crash_count ?? 0) > CRASH_DEMOTE_THRESHOLD) {
        this.db
          .query("UPDATE components SET rung = 'approved', blessed_ms = NULL WHERE id = ?")
          .run(id);
        return { demoted: true };
      }
      return { demoted: false };
    })();
  }

  // Run the bless admission gates against a stored component (v0.3 prereqs §1). Pure check — it writes
  // an audit row (with the source the gates ran against, M2) but does NOT promote (promotion is the
  // human's, after they see the source diff). Used by the injected-driver path (tests) and as the
  // shared gate runner; production stores its verdict via recordAdmission from the live renderer.
  admit(id: string, driver: AdmissionDriver): AdmissionResult {
    const component = this.get(id);
    if (!component) throw new Error(`no component ${id} to admit`);
    const result = runAdmissionGates(component.source, component.manifest, driver);
    this.writeAdmission(id, result, component.source);
    return result;
  }

  // Store an admission verdict the LIVE renderer produced (M2; v0.3 prereqs §1/§2). The render-dependent
  // gates need a renderer round-trip — out of the daemon's reach by invariant — so in production they
  // run in the live session (renderer connected) and the renderer submits the verdict here, keyed to the
  // exact source it ran against, plus the cells thumbnail. `tuitor bless` later VERIFIES this stored
  // verdict against the current source; no renderer is needed at bless time. The audit row is the record.
  recordAdmission(id: string, result: AdmissionResult, snapshot?: CellsDetail): void {
    const component = this.get(id);
    if (!component) throw new Error(`no component ${id} to record admission for`);
    this.db.transaction(() => {
      this.writeAdmission(id, result, component.source);
      // Keep the thumbnail the gates produced so bless can show/store it without re-rendering. Stored on
      // the component row (NULL-able) — overwritten by a later admission run; the bless ceremony reads it.
      if (snapshot)
        this.db
          .query("UPDATE components SET snapshot = ? WHERE id = ?")
          .run(JSON.stringify(snapshot), id);
    })();
  }

  // The latest stored admission verdict for a component (M2), or undefined if it was never admitted.
  // `passed` is the verdict; `source` is the source the gates ran against (so bless can reject a stale
  // pass against since-changed source); `detail` names the failing gate. Read by the bless verify path.
  latestAdmission(id: string): { passed: boolean; source: string; detail: string } | undefined {
    const row = this.db
      .query<{ verdict: string; detail: string; source: string }, [string]>(
        "SELECT verdict, detail, source FROM component_admissions WHERE component_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get(id);
    if (!row) return undefined;
    return { passed: row.verdict === "pass", source: row.source, detail: row.detail };
  }

  private writeAdmission(id: string, result: AdmissionResult, source: string): void {
    this.db
      .query(
        "INSERT INTO component_admissions (component_id, recorded_ms, verdict, detail, source) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        id,
        this.clock(),
        result.passed ? "pass" : "fail",
        result.passed ? "" : result.detail,
        source,
      );
  }

  // Promote to blessed — a HUMAN act, reachable only from the CLI bless ceremony after the source-diff
  // review (ADR-0014: the agent has no path here). Requires the admission gates to have passed
  // (re-run here so a stale prior pass can't bless a since-changed component); stores the bless
  // thumbnail, stamps blessed_ms, and zeroes the counters (the reuse metric counts from the bless).
  promoteToBlessed(id: string, driver: AdmissionDriver, snapshot?: CellsDetail): AdmissionResult {
    const result = this.admit(id, driver);
    if (!result.passed) return result;
    this.markBlessed(id, snapshot);
    return result;
  }

  // Promote to blessed by VERIFYING the STORED admission verdict (M2; production bless, no renderer at
  // bless time). The verdict must be a pass AND it must have run against the component's CURRENT source
  // (a stale pass against since-changed code cannot bless — the exact staleness the re-run guards in the
  // driver path). A missing or failing or stale admission Refuses with a clear message — NEVER a silent
  // pass. On success: rung='blessed', the stored thumbnail kept (or the supplied one), counters zeroed.
  promoteFromStoredAdmission(id: string, snapshot?: CellsDetail): AdmissionResult {
    const component = this.get(id);
    if (!component) return { passed: false, detail: `no component ${id}` };
    const admission = this.latestAdmission(id);
    if (!admission) {
      return {
        passed: false,
        detail:
          "no admission gate result on record; the component must be admitted in a live session (renderer connected) before it can be blessed",
      };
    }
    if (admission.source !== component.source) {
      return {
        passed: false,
        detail:
          "the stored admission ran against an earlier source; the component changed since — re-admit it in a live session before blessing",
      };
    }
    if (!admission.passed) {
      return { passed: false, detail: `admission gates failed: ${admission.detail}` };
    }
    this.markBlessed(id, snapshot);
    return { passed: true };
  }

  // Promote to the installed rung — the deliberate-install trust act (roadmap 06 "The installed rung";
  // ADR-0014/0019). Reached ONLY from the ExtensionRegistry's install path, which itself is reached
  // ONLY through the renderer-only `installExtension` route (a human running `tuitor install` =
  // vouching for the code, like bless). The agent has no path here. Mirrors markBlessed: it stamps the
  // bless clock (so mayMountRestricted's blessed||installed branch substitutes the STORED reviewed
  // source) and zeroes the counters. No admission gate is re-run — the human's install IS the review
  // (the extension ships its own code reviewed at install time, not authored by the agent in-session).
  // A no-op for an unknown id (the install path stores the row first, then promotes it).
  markInstalled(id: string): void {
    if (!this.get(id)) return;
    this.db.transaction(() => {
      this.db
        .query("UPDATE components SET rung = 'installed', blessed_ms = ? WHERE id = ?")
        .run(this.clock(), id);
      this.db
        .query(
          "UPDATE component_stats SET usage_count = 0, crash_count = 0, last_used_ms = NULL WHERE component_id = ?",
        )
        .run(id);
    })();
  }

  private markBlessed(id: string, snapshot?: CellsDetail): void {
    this.db.transaction(() => {
      // Keep the supplied thumbnail, or preserve the one a prior admission stored (COALESCE) rather than
      // nulling it — the bless thumbnail is the cells grid the gates produced.
      this.db
        .query(
          "UPDATE components SET rung = 'blessed', snapshot = COALESCE(?, snapshot), blessed_ms = ? WHERE id = ?",
        )
        .run(snapshot ? JSON.stringify(snapshot) : null, this.clock(), id);
      this.db
        .query(
          "UPDATE component_stats SET usage_count = 0, crash_count = 0, last_used_ms = NULL WHERE component_id = ?",
        )
        .run(id);
    })();
  }

  // The reuse metric (v0.3 prereqs §5): usage_count over sessions-since-bless, shipped in tuitor stats
  // (the library does not ship without it). Returns the raw counters + the bless stamp so the CLI can
  // compute and display the ratio; undefined for an unknown id.
  stats(id: string): { usageCount: number; crashCount: number; blessedMs?: number } | undefined {
    const row = this.db
      .query<{ usage_count: number; crash_count: number; blessed_ms: number | null }, [string]>(
        `SELECT s.usage_count, s.crash_count, c.blessed_ms
         FROM component_stats s JOIN components c ON c.id = s.component_id
         WHERE s.component_id = ?`,
      )
      .get(id);
    if (!row) return undefined;
    return {
      usageCount: row.usage_count,
      crashCount: row.crash_count,
      ...(row.blessed_ms !== null ? { blessedMs: row.blessed_ms } : {}),
    };
  }

  // The library overview the reuse metric surfaces (M4; v0.3 prereqs §5: "do not ship the library
  // without the metric"). One row per stored component with its rung + counters + bless stamp, so
  // `tuitor library` can show the reuse metric (usage_count, crash_count, blessed_ms) — the metric the
  // roadmap requires before the library ships. Ordered blessed-first then by usage, so the most-reused
  // components lead. The CLI formats the ratio; the daemon returns the raw numbers (no judgement copy).
  overview(): {
    id: string;
    name: string;
    version: string;
    rung: Rung;
    usageCount: number;
    crashCount: number;
    blessedMs?: number;
  }[] {
    const rows = this.db
      .query<
        {
          id: string;
          name: string;
          version: string;
          rung: Rung;
          blessed_ms: number | null;
          usage_count: number;
          crash_count: number;
        },
        []
      >(
        `SELECT c.id, c.name, c.version, c.rung, c.blessed_ms, s.usage_count, s.crash_count
         FROM components c JOIN component_stats s ON s.component_id = c.id
         ORDER BY (c.rung = 'blessed') DESC, s.usage_count DESC, c.id ASC`,
      )
      .all();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      version: r.version,
      rung: r.rung,
      usageCount: r.usage_count,
      crashCount: r.crash_count,
      ...(r.blessed_ms !== null ? { blessedMs: r.blessed_ms } : {}),
    }));
  }
}

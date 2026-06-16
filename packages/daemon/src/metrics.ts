import type { Database } from "bun:sqlite";
import type { FsrsState } from "@tuitor/schemas";
import {
  METRICS_MIN_ATTEMPTS,
  METRICS_VERSION,
  type OffloadingMetrics,
  type RetentionTrend,
} from "@tuitor/schemas";
import { retrievability } from "./fsrs";

// Offloading-health metrics (v0.2; roadmap 02 §5, doc 8/D-9). Plain functions over the Database,
// like the Grader in fsrs.ts — no class, no seam ceremony, one adapter. Read-only: these derive
// from the Registrar's existing tables (grade_reports for attempts/reveals, hint_state for hint
// depth) and NEVER touch FSRS state or parameters. v0.2 surfaces raw numbers; the open-learner-
// model screen is v0.4.
//
// The window is clock-based on the attempt time (grade_reports.recorded_ms is stamped from the
// injected clock, ADR-0010), so the same fromMs/toMs replays byte-identically. `track` scopes the
// attempts to one Track through the Item's Concepts (items -> item_concepts -> concepts.track_id),
// or spans all Tracks when omitted (the cross-track picture).
//
// Below METRICS_MIN_ATTEMPTS the rate fields are omitted (undefined), never a fabricated 0%/100%:
// a 1/1 immediate-reveal rate is noise, not signal. The caller (the CLI `tuitor stats`) shows
// "not enough data yet" from the floor, with the honest attempt count.

type ReportRow = { item_id: string; raw: string };

// Compute the offloading metrics over the window [fromMs, toMs] for `track` (null = all tracks).
// `toMs` is the injected now; `fromMs` null means no lower bound (all time up to now). The
// grade_reports rows split into reveals (raw.reveal — a learner offload, always learner-initiated
// per the Registrar's recordReveal) and attempts (everything else). Hint depth is read from
// hint_state per Item touched by an attempt in the window — hint_state is the server-side
// escalation record (ADR-0005), the same source struggleSnapshot reads.
export function offloadingMetrics(
  db: Database,
  toMs: number,
  fromMs: number | null,
  track: string | null,
): OffloadingMetrics {
  const lower = fromMs ?? 0;
  // The graded reports in the window, scoped to the Track when given. recorded_ms is the attempt
  // time; the join is DISTINCT-safe because grade_reports has one row per attempt/reveal (an Item
  // links ≥1 Concept, so the item_concepts join could fan out — GROUP BY the report id collapses
  // it back to one row per report). Order is irrelevant to the aggregate; left unspecified.
  const rows: ReportRow[] = track
    ? db
        .query<ReportRow, [string, number, number]>(
          `SELECT g.item_id AS item_id, g.raw AS raw FROM grade_reports g
           WHERE g.id IN (
             SELECT DISTINCT g2.id FROM grade_reports g2
             JOIN item_concepts ic ON ic.item_id = g2.item_id
             JOIN concepts c ON c.id = ic.concept_id
             WHERE c.track_id = ? AND g2.recorded_ms >= ? AND g2.recorded_ms <= ?
           )`,
        )
        .all(track, lower, toMs)
    : db
        .query<ReportRow, [number, number]>(
          "SELECT item_id, raw FROM grade_reports WHERE recorded_ms >= ? AND recorded_ms <= ?",
        )
        .all(lower, toMs);

  let attempts = 0;
  let reveals = 0;
  const attemptedItems = new Set<string>();
  for (const r of rows) {
    const raw = JSON.parse(r.raw) as { correct?: boolean; reveal?: boolean };
    if (raw.reveal) {
      reveals += 1;
      continue;
    }
    attempts += 1;
    attemptedItems.add(r.item_id);
  }

  // Hint depth + unassisted success need the per-Item hint level. hint_state is cumulative (the
  // max level ever delivered for an Item, not time-windowed), so this is an Item-level read over
  // the Items attempted in the window — an honest approximation, documented: a window's hint depth
  // reflects the deepest hint reached on each Item touched, not a per-attempt count (grade_reports
  // does not store hintsUsed, so a precise per-attempt depth is not recoverable from the journal).
  let hintLevelSum = 0;
  let unassistedCorrect = 0;
  // Re-walk to count correct-no-hint attempts: an attempt is unassisted-correct when raw.correct
  // is true AND the Item carries no hint state (max_level 0/absent). Cached hint lookups keep this
  // one query per distinct Item rather than per attempt.
  const hintOf = new Map<string, number>();
  const hintLevel = (item: string): number => {
    const cached = hintOf.get(item);
    if (cached !== undefined) return cached;
    const row = db
      .query<{ max_level: number }, [string]>("SELECT max_level FROM hint_state WHERE item_id = ?")
      .get(item);
    const level = row?.max_level ?? 0;
    hintOf.set(item, level);
    return level;
  };
  for (const item of attemptedItems) hintLevelSum += hintLevel(item);
  for (const r of rows) {
    const raw = JSON.parse(r.raw) as { correct?: boolean; reveal?: boolean };
    if (raw.reveal) continue;
    if (raw.correct === true && hintLevel(r.item_id) === 0) unassistedCorrect += 1;
  }

  const enough = attempts >= METRICS_MIN_ATTEMPTS;
  return {
    version: METRICS_VERSION,
    track,
    windowFromMs: fromMs,
    windowToMs: toMs,
    attempts,
    immediateRevealRate: enough ? reveals / attempts : undefined,
    // Mean hint depth is per DISTINCT attempted Item: hint_state is cumulative per Item (not
    // per-attempt), so the sum is over distinct Items and the divisor must match — dividing by the
    // attempt count (which can repeat an Item) understates it (finding).
    meanHintDepth: enough ? hintLevelSum / attemptedItems.size : undefined,
    unassistedSuccessRatio: enough ? unassistedCorrect / attempts : undefined,
  };
}

type FsrsRow = { item_id: string; fsrs: string | null };
type AttemptRow = { item_id: string; recorded_ms: number; raw: string };

// The longitudinal learning-outcome signal (Phase 5b/5c; doc 8/D-9): N-day retention of taught
// Items + the unassisted-success delta over time. Read-only over the SAME tables offloadingMetrics
// reads (items.fsrs for live recall, grade_reports for the attempt history), FSRS-untouching — it
// reads the forgetting curve, never reschedules. `track` scopes to one Track's Items, null spans
// all. `toMs` (the injected now) drives the live retrievability; the unassisted delta has no lower
// bound (the whole history is the longitudinal window, split into two halves by attempt time).
export function retentionTrend(db: Database, toMs: number, track: string | null): RetentionTrend {
  // The taught Items: scheduled (so FSRS-backed) AND actually attempted — an Item proposed but never
  // attempted has no learning to retain, so it is not part of "what was taught and stuck". Scoped to
  // the Track through item_concepts -> concepts.track_id when given (DISTINCT — an Item links >=1
  // Concept). The id ORDER is irrelevant to the mean; left to rowid for a stable scan.
  const taughtRows: FsrsRow[] = track
    ? db
        .query<FsrsRow, [string]>(
          `SELECT DISTINCT i.id AS item_id, i.fsrs AS fsrs FROM items i
           JOIN item_concepts ic ON ic.item_id = i.id
           JOIN concepts c ON c.id = ic.concept_id
           WHERE c.track_id = ? AND i.status = 'scheduled' AND i.fsrs IS NOT NULL
             AND EXISTS (SELECT 1 FROM item_attempts a WHERE a.item_id = i.id)
           ORDER BY i.rowid`,
        )
        .all(track)
    : db
        .query<FsrsRow, []>(
          `SELECT id AS item_id, fsrs FROM items
           WHERE status = 'scheduled' AND fsrs IS NOT NULL
             AND EXISTS (SELECT 1 FROM item_attempts a WHERE a.item_id = items.id)
           ORDER BY rowid`,
        )
        .all();
  let retentionSum = 0;
  let taughtItems = 0;
  for (const r of taughtRows) {
    if (!r.fsrs) continue;
    const state = JSON.parse(r.fsrs) as FsrsState;
    const recall = retrievability(state, toMs);
    if (recall === undefined) continue;
    retentionSum += recall;
    taughtItems += 1;
  }

  // The full graded ATTEMPT history (reveals excluded — they are offloads, not attempts), oldest
  // first, scoped the same way. recorded_ms is the attempt clock; the id ASC tiebreaker is total (a
  // stepping clock is not unique), so the early/recent split is deterministic. The track-scoped read
  // mirrors offloadingMetrics' DISTINCT-by-report-id collapse so the item_concepts fan-out can't
  // double-count a multi-Concept Item.
  const attemptRows: AttemptRow[] = track
    ? db
        .query<AttemptRow, [string, number]>(
          `SELECT g.item_id AS item_id, g.recorded_ms AS recorded_ms, g.raw AS raw
           FROM grade_reports g
           WHERE g.id IN (
             SELECT DISTINCT g2.id FROM grade_reports g2
             JOIN item_concepts ic ON ic.item_id = g2.item_id
             JOIN concepts c ON c.id = ic.concept_id
             WHERE c.track_id = ? AND g2.recorded_ms <= ?
           )
           ORDER BY g.recorded_ms, g.id`,
        )
        .all(track, toMs)
    : db
        .query<AttemptRow, [number]>(
          `SELECT item_id, recorded_ms, raw FROM grade_reports
           WHERE recorded_ms <= ? ORDER BY recorded_ms, id`,
        )
        .all(toMs);

  // An attempt is unassisted-correct when it is a real attempt (not a reveal), graded correct, and
  // the Item carries no hint state (max_level 0/absent) — the same definition offloadingMetrics uses,
  // shared here so the longitudinal split and the snapshot agree on "got it on their own".
  const hintOf = new Map<string, number>();
  const hintLevel = (item: string): number => {
    const cached = hintOf.get(item);
    if (cached !== undefined) return cached;
    const row = db
      .query<{ max_level: number }, [string]>("SELECT max_level FROM hint_state WHERE item_id = ?")
      .get(item);
    const level = row?.max_level ?? 0;
    hintOf.set(item, level);
    return level;
  };
  const attempts: { unassisted: boolean }[] = [];
  for (const r of attemptRows) {
    const raw = JSON.parse(r.raw) as { correct?: boolean; reveal?: boolean };
    if (raw.reveal) continue;
    attempts.push({ unassisted: raw.correct === true && hintLevel(r.item_id) === 0 });
  }

  const total = attempts.length;
  const enough = total >= METRICS_MIN_ATTEMPTS;
  // Split the chronological attempt stream in half: the EARLIER half is the learner's footing at the
  // start of the history, the RECENT half their footing now. The midpoint floors, so an odd count
  // puts the extra attempt in the recent half (the more-current evidence). Each half's unassisted
  // ratio is its unassisted-correct count over its size; the delta is recent − early.
  const ratioOf = (slice: { unassisted: boolean }[]): number =>
    slice.length === 0 ? 0 : slice.filter((a) => a.unassisted).length / slice.length;
  const mid = Math.floor(total / 2);
  const earlyUnassisted = enough ? ratioOf(attempts.slice(0, mid)) : undefined;
  const recentUnassisted = enough ? ratioOf(attempts.slice(mid)) : undefined;
  const unassistedSuccessDelta =
    earlyUnassisted !== undefined && recentUnassisted !== undefined
      ? recentUnassisted - earlyUnassisted
      : undefined;

  return {
    version: METRICS_VERSION,
    track,
    nowMs: toMs,
    taughtItems,
    retention: taughtItems > 0 ? retentionSum / taughtItems : undefined,
    attempts: total,
    earlyUnassisted,
    recentUnassisted,
    unassistedSuccessDelta,
  };
}

import type { Database } from "bun:sqlite";
import { METRICS_MIN_ATTEMPTS, METRICS_VERSION, type OffloadingMetrics } from "@tuitor/schemas";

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

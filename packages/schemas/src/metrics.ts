import { z } from "zod";

// Offloading-health metrics + the cost meter (v0.2; roadmap 02 §5-6, prerequisites "offloading
// metrics surface" + "cost meter"; doc 1 §9, doc 8/D-9). The measurement layer that proves the
// tutor is making the learner stronger, not weaker. v0.2 surfaces RAW NUMBERS only (the
// open-learner-model screen is v0.4) — these shapes carry plain numbers and window metadata, no
// judgement copy. The CLI `tuitor stats` prints them honestly, including a "not enough data yet"
// floor instead of a misleading rate over too few attempts.

export const METRICS_VERSION = 1;

// The minimum attempts a window must hold before its rates are reported as numbers. Below it the
// rate fields are undefined ("not enough data yet"): a 1/1 immediate-reveal rate reads as 100%
// offloading, which is noise, not signal — a small floor keeps the dashboard honest rather than
// alarming on a single attempt. Kept small (the owner's own early use has few attempts) but
// nonzero so 0/0 and 1/1 never surface as a rate.
export const METRICS_MIN_ATTEMPTS = 5;

// The offloading-health snapshot over one clock window (doc 8/D-9). Every rate is undefined below
// the attempt floor — never a fabricated 0% or 100% off a thin sample. Derived read-only from the
// Registrar tables (item_attempts, grade_reports, hint_state); it never touches FSRS state.
export const OffloadingMetrics = z.object({
  version: z.literal(METRICS_VERSION),
  // The track the metrics were scoped to, or null for all tracks (the cross-track picture).
  track: z.string().nullable(),
  // The clock window the metrics cover: [fromMs, toMs]. fromMs is null for "all time" (no lower
  // bound); toMs is the injected now the read was taken at. Attempts are bucketed by attempted_ms.
  windowFromMs: z.number().int().nonnegative().nullable(),
  windowToMs: z.number().int().nonnegative(),
  // Total graded attempts in the window — the denominator the floor is checked against, surfaced
  // so the CLI can show "n attempts (need m)" rather than a bare "not enough data".
  attempts: z.number().int().nonnegative(),
  // Immediate-reveal rate: learner-initiated reveals over attempts. The clearest offloading signal
  // ("just tell me"). Undefined below the floor.
  immediateRevealRate: z.number().min(0).max(1).optional(),
  // Mean hint depth per attempt: total hint levels delivered over attempts. Rising depth = leaning
  // harder on hints. Undefined below the floor. Not capped at 3 — the SUM across attempts.
  meanHintDepth: z.number().nonnegative().optional(),
  // Unassisted-success ratio: correct attempts that took no hint, over attempts. The "got it on
  // their own" signal. Undefined below the floor.
  unassistedSuccessRatio: z.number().min(0).max(1).optional(),
});
export type OffloadingMetrics = z.infer<typeof OffloadingMetrics>;

// Per-turn token/cost usage the agent reports through the journaled `reportUsage` route (v0.2;
// prerequisites "cost meter"). The status bar shows the session cumulative. pi exposes real
// provider usage on each assistant turn (input/output token counts and a computed cost), so this
// carries measured numbers, not estimates; `costUsd` is optional for an adapter that has tokens
// but no cost (e.g. the scripted adapter, which reports nothing — it spends no tokens).
export const UsageReport = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
});
export type UsageReport = z.infer<typeof UsageReport>;

// What `reportUsage` returns: the session cumulative after folding in this turn's report. The
// status bar reads these to render "▸ 12.3k tok  $0.04". Cost is undefined until at least one
// report carried a cost (an all-token-no-cost session shows tokens only — honest, not a fake $0).
export const SessionUsage = z.object({
  version: z.literal(METRICS_VERSION),
  session: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
});
export type SessionUsage = z.infer<typeof SessionUsage>;

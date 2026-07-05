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

// The longitudinal learning-outcome signal (v0.x Phase 5b/5c; doc 8/D-9). Offloading-health is a
// snapshot of HOW the learner answered; this is the EVIDENCE that the teaching is making them
// stronger over time — the number that turns "evidence-aligned design" into a measured outcome.
// Two read-only signals derived from the same Registrar tables (grade_reports for the attempt
// history, items.fsrs for the live memory state), never touching FSRS scheduling:
//   - retention: the mean CURRENT FSRS recall probability across the learner's taught (scheduled +
//     attempted) Items — "of everything you were taught, how much is still in your head right now".
//     The N-day retention of taught Items, read live off the forgetting curve.
//   - unassistedSuccessDelta: the change in unassisted-success ratio from the FIRST half of the
//     attempt history to the SECOND — a positive number means the learner is getting it right on
//     their own MORE often as the curriculum progresses (the effortful-friction-reads-as-progress
//     signal, the counter to the "feels worse" trap). Computed over the SAME attempt floor as the
//     offloading rates, so a thin history reports the halves' counts and an undefined delta rather
//     than a noisy swing off one or two attempts.
// Plain numbers + counts, no text-bearing record (mirrors OffloadingMetrics/decayForecast), so the
// route carries no taint seam. `track` scopes to one Track (null = all). Every field below the
// evidence floor is undefined, never a fabricated value.
export const RetentionTrend = z.object({
  version: z.literal(METRICS_VERSION),
  track: z.string().nullable(),
  // The injected now the live retention was read at (the forgetting curve is clock-relative).
  nowMs: z.number().int().nonnegative(),
  // How many taught (scheduled + attempted) Items the retention average is taken over. Zero when
  // nothing has been taught and reviewed yet — then `retention` is undefined (no taught memory to
  // measure), never a fake 0%.
  taughtItems: z.number().int().nonnegative(),
  // Mean current recall across the taught Items, 0..1. Undefined when `taughtItems` is 0.
  retention: z.number().min(0).max(1).optional(),
  // The total graded attempts the delta is split over (the same denominator the offloading floor
  // checks), surfaced so the CLI can show "n attempts (need m)" honestly.
  attempts: z.number().int().nonnegative(),
  // Unassisted-success ratio over the EARLIER half of the attempt history (0..1). Undefined below
  // the floor (too few attempts to split into two honest halves).
  earlyUnassisted: z.number().min(0).max(1).optional(),
  // Unassisted-success ratio over the RECENT half (0..1). Undefined below the floor.
  recentUnassisted: z.number().min(0).max(1).optional(),
  // recentUnassisted − earlyUnassisted: positive = improving on their own over time. The headline
  // longitudinal outcome. Undefined below the floor.
  unassistedSuccessDelta: z.number().min(-1).max(1).optional(),
});
export type RetentionTrend = z.infer<typeof RetentionTrend>;

// Per-turn token/cost usage the agent reports through the journaled `reportUsage` route (v0.2;
// prerequisites "cost meter"). The status bar shows the session cumulative. pi exposes real
// provider usage on each assistant turn (input/output token counts and a computed cost), so this
// carries measured numbers, not estimates; `costUsd` is optional for an adapter that has tokens
// but no cost (e.g. the scripted adapter, which reports nothing — it spends no tokens).
export const UsageReport = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
  // Provider prompt-cache telemetry (additive, optional — STABILITY additive-evolution). ADR-0011's
  // whole economics rests on the provider cache hitting the frozen prefix; these two numbers are the
  // MEASUREMENT of that promise: tokens read from the provider's prompt cache this turn, and tokens
  // written into it. Both are omitted — never 0 — when the provider payload carries no cache fields,
  // so a downstream reader (`tuitor doctor`'s cache section) can tell "no telemetry" apart from
  // "cache genuinely never hit" and never fakes a number. `inputTokens` stays what it always was:
  // the UNCACHED input tokens (providers bill cache reads/writes separately), so old readers keep
  // reading the same meaning — nothing is repurposed.
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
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

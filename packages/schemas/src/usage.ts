import { z } from "zod";

// The cost meter. The agent reports each model call's measured usage through the journaled
// `reportUsage` route; the status bar shows the session cumulative.

export const USAGE_VERSION = 1;

// One model call's usage. pi exposes real provider usage on each assistant turn (input/output token
// counts and a computed cost), so this carries measured numbers, not estimates; `costUsd` is optional
// for an adapter that has tokens but no cost (the scripted adapter reports nothing — it spends no
// tokens).
export const UsageReport = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
  // Provider prompt-cache telemetry: tokens read from the provider's prompt cache this call, and
  // tokens written into it. Both are omitted — never 0 — when the provider payload carries no cache
  // fields, so `tuitor doctor` can tell "no telemetry" apart from "cache never hit". `inputTokens` is
  // the UNCACHED input tokens (providers bill cache reads/writes separately).
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
});
export type UsageReport = z.infer<typeof UsageReport>;

// What `reportUsage` returns: the session cumulative after folding in this call's report. The
// status bar reads these to render "▸ 12.3k tok  $0.04". Cost is undefined until at least one
// report carried a cost (an all-token-no-cost session shows tokens only — honest, not a fake $0).
export const SessionUsage = z.object({
  version: z.literal(USAGE_VERSION),
  session: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
});
export type SessionUsage = z.infer<typeof SessionUsage>;

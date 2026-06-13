import { z } from "zod";

// Provider/model config for the pi adapter (roadmap v0.1 "provider/model config"; ADR-0011 "one
// model in the main loop"). Env-driven because tuitord spawns tuitor-agent (ADR-0017): the model
// id is explicit in config with a documented default, and the API key is read from the
// environment and *never stored* — it lives in process env only, is not journaled, and is not
// written to any file the daemon owns (local-first: the key leaves the machine only as the
// provider call itself).

// The one model in the main tutoring loop (ADR-0011). Documented default; overridable per
// deployment via env so a cheaper/newer model can be pinned without a code change. Side work
// (the v0.2 judge, subagents) runs other models — but never in this loop.
export const DEFAULT_MODEL = "claude-sonnet-4-5";
export const DEFAULT_PROVIDER = "anthropic";

// The fixed-rubric judge model (v0.2; prerequisites §3). A haiku-class model — the judge grades
// against a pre-authored rubric, a cheaper task than tutoring, and the confidence floor catches its
// uncertainty (a guessing judge defers to the learner, never corrupts scheduling). Side work runs
// other models, never the main loop's (ADR-0011). Env-overridable via TUITOR_JUDGE_MODEL.
export const DEFAULT_JUDGE_MODEL = "claude-haiku-4-5-20251001";

// The explicit token budget the ContextAssembler enforces (ADR-0011, doc 6 §6). A deliberate
// ceiling, not a model limit: exceeding it fails loud (ContextBudgetError names compact()),
// never silently truncates. Documented default; env-overridable for a longer-context model.
export const DEFAULT_CONTEXT_BUDGET = 150_000;

const ProviderModelConfig = z.object({
  provider: z.string(),
  model: z.string(),
  apiKey: z.string(),
  contextBudget: z.number().int().positive(),
});
export type ProviderModelConfig = z.infer<typeof ProviderModelConfig>;

// The provider's API-key env var, by provider. Only Anthropic in v0.1's single-model loop;
// adding a provider adds a row, never a new code path.
const API_KEY_ENV: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
};

// Resolve a provider's API key from the environment, failing loud — not lazily at the first
// provider call. A missing key is a configuration error the operator must fix before a session
// begins; surfacing it mid-turn would let a whole lesson set up and then die. The errors name the
// exact env var / supported providers so the fix is obvious. Shared by the tutor and judge readers.
function resolveKey(env: Record<string, string | undefined>, provider: string): string {
  const keyVar = API_KEY_ENV[provider];
  if (!keyVar) {
    throw new Error(
      `unknown provider "${provider}": no API-key env var is registered for it. ` +
        `Supported: ${Object.keys(API_KEY_ENV).join(", ")}.`,
    );
  }
  const apiKey = env[keyVar];
  if (!apiKey || apiKey.length === 0) {
    throw new Error(
      `missing API key: ${keyVar} is not set. The key is read from the environment and never ` +
        `stored (local-first); set it before starting a session.`,
    );
  }
  return apiKey;
}

// Read the provider/model config for the main tutoring loop.
export function readProviderConfig(env: Record<string, string | undefined>): ProviderModelConfig {
  const provider = env.TUITOR_AGENT_PROVIDER ?? DEFAULT_PROVIDER;
  const model = env.TUITOR_AGENT_MODEL ?? DEFAULT_MODEL;
  const apiKey = resolveKey(env, provider);
  const budgetRaw = env.TUITOR_AGENT_CONTEXT_BUDGET;
  const contextBudget = budgetRaw ? Number.parseInt(budgetRaw, 10) : DEFAULT_CONTEXT_BUDGET;
  return ProviderModelConfig.parse({ provider, model, apiKey, contextBudget });
}

// Is a judge configured? The judge runs ONLY when an API key is present (prerequisites §3): tuitord
// supervises tuitor-judge only when this returns true, so a keyless deployment never spawns it and
// every explain-back simply defers to the learner (review never waits on a model). Reads the same
// provider key var as the tutor — the judge is the same provider, a cheaper model.
export function judgeConfigured(env: Record<string, string | undefined>): boolean {
  const provider = env.TUITOR_JUDGE_PROVIDER ?? env.TUITOR_AGENT_PROVIDER ?? DEFAULT_PROVIDER;
  const keyVar = API_KEY_ENV[provider];
  return keyVar !== undefined && (env[keyVar]?.length ?? 0) > 0;
}

// Read the judge's provider/model config (v0.2). Same provider+key as the tutor, a haiku-class
// model by default (DEFAULT_JUDGE_MODEL), env-overridable via TUITOR_JUDGE_MODEL. The context budget
// is irrelevant to the judge (it grades one explanation per call, no append-only conversation), so
// the tutor default is reused unchanged. Fails loud on a missing key, like the tutor config.
export function readJudgeConfig(env: Record<string, string | undefined>): ProviderModelConfig {
  const provider = env.TUITOR_JUDGE_PROVIDER ?? env.TUITOR_AGENT_PROVIDER ?? DEFAULT_PROVIDER;
  const model = env.TUITOR_JUDGE_MODEL ?? DEFAULT_JUDGE_MODEL;
  const apiKey = resolveKey(env, provider);
  return ProviderModelConfig.parse({
    provider,
    model,
    apiKey,
    contextBudget: DEFAULT_CONTEXT_BUDGET,
  });
}

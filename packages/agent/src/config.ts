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

// Read the provider/model config from the environment, failing loud at startup if the API key is
// missing — not at the first provider call. A missing key is a configuration error the operator
// must fix before a session begins; surfacing it lazily would let a whole lesson set up and then
// die mid-turn. The error names the exact env var so the fix is obvious.
export function readProviderConfig(env: Record<string, string | undefined>): ProviderModelConfig {
  const provider = env.TUITOR_AGENT_PROVIDER ?? DEFAULT_PROVIDER;
  const model = env.TUITOR_AGENT_MODEL ?? DEFAULT_MODEL;
  const keyVar = API_KEY_ENV[provider];
  if (!keyVar) {
    throw new Error(
      `unknown provider "${provider}": no API-key env var is registered for it. ` +
        `v0.1 supports: ${Object.keys(API_KEY_ENV).join(", ")}.`,
    );
  }
  const apiKey = env[keyVar];
  if (!apiKey || apiKey.length === 0) {
    throw new Error(
      `missing API key: ${keyVar} is not set. The key is read from the environment and never ` +
        `stored (local-first); set it before starting a native tutoring session.`,
    );
  }
  const budgetRaw = env.TUITOR_AGENT_CONTEXT_BUDGET;
  const contextBudget = budgetRaw ? Number.parseInt(budgetRaw, 10) : DEFAULT_CONTEXT_BUDGET;
  return ProviderModelConfig.parse({ provider, model, apiKey, contextBudget });
}

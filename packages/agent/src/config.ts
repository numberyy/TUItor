import { z } from "zod";
import { authStatus } from "./codex-auth";

// Provider/model config for the model adapter (one model per lesson, ADR-0031). Env-driven because
// tuitord spawns tuitor-agent (ADR-0017): the model id is explicit in config with a documented
// default, and the API key is read from the environment and *never stored* — it lives in process
// env only, is not journaled, and is not written to any file the daemon owns (local-first: the key
// leaves the machine only as the provider call itself).

// The one model in the main tutoring loop (ADR-0011). Documented default; overridable per
// deployment via env so a cheaper/newer model can be pinned without a code change.
export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const DEFAULT_PROVIDER = "anthropic";

// The OpenAI Codex provider id (pi's built-in `openai-codex`, served over the ChatGPT backend). Auth is
// OAuth (the `tuitor login` credential in <dataDir>/auth.json), not an API-key env var — so this
// provider is absent from API_KEY_ENV by design.
export const CODEX_PROVIDER = "openai-codex";

// The default Codex model: `gpt-6.2-sol`, from pi's built-in `openai-codex` catalog (a ChatGPT
// account refuses the older gpt-5.5). Override with TUITOR_AGENT_MODEL; `tuitor doctor` says whether
// the chosen id is in the catalog.
export const DEFAULT_CODEX_MODEL = "gpt-6.2-sol";

// Reasoning effort (pi's "thinking level") for reasoning-capable models. Default `low`: at `medium` the
// model sometimes reasons for seconds before a level 4 question, and it graded a set of right, wrong and
// half-right answers no better (`low` and `medium` both graded all of them right). Override with
// TUITOR_AGENT_REASONING_EFFORT. pi clamps it to the model's supported levels and maps it to the
// provider's reasoning-effort param.
export const DEFAULT_REASONING_EFFORT = "low";
const REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high"] as const;

// How the main loop authenticates. `apiKey` providers (anthropic) read a key from the env and hand
// it to pi in-memory; `oauth` providers (openai-codex) carry no key — pi reads a stored OAuth token
// from <dataDir>/auth.json at call time and refreshes it. The shape is discriminated so a missing
// ANTHROPIC_API_KEY can never masquerade as a configured codex session, and so model.ts
// branches on `auth` rather than sniffing the provider string. `apiKey` is present only on the
// apiKey shape; OAuth carries no secret in this object at all (local-first).
const ReasoningEffort = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;
const ApiKeyConfig = z.object({
  auth: z.literal("apiKey"),
  provider: z.string(),
  model: z.string(),
  apiKey: z.string(),
  // The variable the key came from: a refused key names it.
  keyVar: z.string(),
  reasoningEffort: ReasoningEffort.optional(),
});
const OAuthConfig = z.object({
  auth: z.literal("oauth"),
  provider: z.string(),
  model: z.string(),
  reasoningEffort: ReasoningEffort.optional(),
});
const ProviderModelConfig = z.discriminatedUnion("auth", [ApiKeyConfig, OAuthConfig]);
export type ProviderModelConfig = z.infer<typeof ProviderModelConfig>;

// The provider's API-key env var, by provider. Anthropic is the v0.1 single-model loop; the
// openai-codex provider is deliberately absent — its auth is OAuth (a `tuitor login` credential),
// not a key — so resolveKey treats it as "no key var registered", never throwing for
// a missing one. Adding a key-based provider adds a row; adding an OAuth one does not.
const API_KEY_ENV: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
};

// Resolve a provider's API key from the environment, failing loud — not lazily at the first
// provider call. A missing key is a configuration error the operator must fix before a session
// begins; surfacing it mid-turn would let a whole lesson set up and then die. The errors name the
// exact env var / supported providers so the fix is obvious.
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

// The provider that runs the tutor: TUITOR_AGENT_PROVIDER if it is set, else Codex if a `tuitor login` is
// stored in the data dir, else Anthropic if its key is set. With none of them there is no default: the
// error says how to set one up.
function resolveProvider(env: Record<string, string | undefined>): string {
  const explicit = env.TUITOR_AGENT_PROVIDER;
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const dataDir = env.TUITOR_DATA_DIR;
  if (dataDir !== undefined && dataDir.length > 0 && authStatus(dataDir).configured) {
    return CODEX_PROVIDER;
  }
  const defaultKeyVar = API_KEY_ENV[DEFAULT_PROVIDER];
  if (defaultKeyVar && (env[defaultKeyVar]?.length ?? 0) > 0) return DEFAULT_PROVIDER;
  throw new Error(
    "no tutor provider configured — run `tuitor login` to sign in to ChatGPT/Codex, " +
      "or set ANTHROPIC_API_KEY. (Or set TUITOR_AGENT_PROVIDER explicitly.)",
  );
}

// The provider and model of the tutor. The CLI reads it before a lesson and prints the error, and the
// tutor process reads it again. The Codex provider needs no key: pi reads its sign-in from
// <dataDir>/auth.json at call time.
export function readProviderConfig(env: Record<string, string | undefined>): ProviderModelConfig {
  const provider = resolveProvider(env);
  if (provider === CODEX_PROVIDER) {
    const model = env.TUITOR_AGENT_MODEL ?? DEFAULT_CODEX_MODEL;
    const reasoningEffort = env.TUITOR_AGENT_REASONING_EFFORT ?? DEFAULT_REASONING_EFFORT;
    return ProviderModelConfig.parse({
      auth: "oauth",
      provider,
      model,
      reasoningEffort,
    });
  }
  const model = env.TUITOR_AGENT_MODEL ?? DEFAULT_MODEL;
  const apiKey = resolveKey(env, provider);
  // Reasoning effort is opt-in for key-based providers (left unset = the model's own default; the
  // field is then absent, not undefined); the Codex tutor loop has the default above.
  const reasoningEffort = env.TUITOR_AGENT_REASONING_EFFORT;
  return ProviderModelConfig.parse({
    auth: "apiKey",
    provider,
    model,
    apiKey,
    keyVar: API_KEY_ENV[provider],
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });
}

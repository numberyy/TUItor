import { z } from "zod";
import { authStatus } from "./codex-auth";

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

// The OpenAI Codex provider id (pi's built-in `openai-codex`, served over the ChatGPT backend).
// Selected via TUITOR_AGENT_PROVIDER=openai-codex; auth is OAuth via AuthStorage (a `tuitor login`
// credential), not an API-key env var — so this provider is absent from API_KEY_ENV by design.
export const CODEX_PROVIDER = "openai-codex";

// The default Codex model: `gpt-5.5` (the strongest id pi 0.79.1's OAuth `openai-codex` provider
// registers — alongside `gpt-5.3-codex-spark`, `gpt-5.4`, `gpt-5.4-mini`). The gpt-5.1 ids live only
// under the API-key `openai` provider, not this OAuth one. Override with TUITOR_AGENT_MODEL.
export const DEFAULT_CODEX_MODEL = "gpt-5.5";

// Reasoning effort (pi's "thinking level") for reasoning-capable models. Default `medium`: the
// teaching task — classify the knowledge type, pick the EXACT visual node, author its scene JSON,
// and gate it — needs real deliberation. Live dogfood showed `low` collapses to the reflexive
// prefab (a prose worked-example / markdown box even when explicitly asked to "graph it"); raising
// to `medium` made the agent reach for a real chart-bearing visual on the same prompt. Set `low`
// for fast dev iteration or `high` for maximum depth via TUITOR_AGENT_REASONING_EFFORT. pi clamps
// it to the model's supported levels and maps it to the provider's reasoning-effort param
// (gpt-5.x → OpenAI reasoning effort).
export const DEFAULT_REASONING_EFFORT = "medium";
const REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high"] as const;

// The fixed-rubric judge model (v0.2; prerequisites §3). A haiku-class model — the judge grades
// against a pre-authored rubric, a cheaper task than tutoring, and the confidence floor catches its
// uncertainty (a guessing judge defers to the learner, never corrupts scheduling). Side work runs
// other models, never the main loop's (ADR-0011). Env-overridable via TUITOR_JUDGE_MODEL.
export const DEFAULT_JUDGE_MODEL = "claude-haiku-4-5-20251001";

// The explicit token budget the ContextAssembler enforces (ADR-0011, doc 6 §6). A deliberate
// ceiling, not a model limit: exceeding it fails loud (ContextBudgetError names compact()),
// never silently truncates. Documented default; env-overridable for a longer-context model.
export const DEFAULT_CONTEXT_BUDGET = 150_000;

// How the main loop authenticates. `apiKey` providers (anthropic) read a key from the env and hand
// it to pi in-memory; `oauth` providers (openai-codex) carry no key — pi reads a stored OAuth token
// from AuthStorage at call time and refreshes it. The shape is discriminated so a missing
// ANTHROPIC_API_KEY can never masquerade as a configured codex session, and so the pi adapter
// branches on `auth` rather than sniffing the provider string. `apiKey` is present only on the
// apiKey shape; OAuth carries no secret in this object at all (local-first).
const ReasoningEffort = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;
const ApiKeyConfig = z.object({
  auth: z.literal("apiKey"),
  provider: z.string(),
  model: z.string(),
  apiKey: z.string(),
  contextBudget: z.number().int().positive(),
  reasoningEffort: ReasoningEffort.optional(),
});
const OAuthConfig = z.object({
  auth: z.literal("oauth"),
  provider: z.string(),
  model: z.string(),
  contextBudget: z.number().int().positive(),
  reasoningEffort: ReasoningEffort.optional(),
});
const ProviderModelConfig = z.discriminatedUnion("auth", [ApiKeyConfig, OAuthConfig]);
export type ProviderModelConfig = z.infer<typeof ProviderModelConfig>;

// The API-key-bearing variant. The judge is always this shape (readJudgeConfig resolves a key), so
// the Anthropic judge takes it directly and reads `apiKey` without a discriminant check.
export type ApiKeyConfig = z.infer<typeof ApiKeyConfig>;

// The provider's API-key env var, by provider. Anthropic is the v0.1 single-model loop; the
// openai-codex provider is deliberately absent — its auth is OAuth (a `tuitor login` credential),
// not a key — so resolveKey/judgeConfigured treat it as "no key var registered", never throwing for
// a missing one. Adding a key-based provider adds a row; adding an OAuth one does not.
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

// Resolve which provider drives the tutor loop, fixing the first-run hang (v0.5 first-run
// robustness): an EXPLICIT TUITOR_AGENT_PROVIDER always wins (override). With none set, auto-detect
// from the shared data dir rather than blindly defaulting to anthropic — the bug a learner who ran
// `tuitor login` (Codex) but never exported TUITOR_AGENT_PROVIDER=openai-codex used to hit, where the
// daemon's agent child defaulted to anthropic, threw on the missing ANTHROPIC_API_KEY, crash-looped,
// and the live lesson hung forever at "tutor is thinking". Order: a stored Codex credential (a
// `tuitor login`, read from <dataDir>/auth.json — the SAME dir the daemon hands the child) selects
// openai-codex; else an ANTHROPIC_API_KEY selects anthropic; else neither is configured, so we THROW
// a clear, actionable error here at startup (fail loud, never a broken default that hangs mid-turn).
// authStatus never throws on a missing dir/file (returns configured:false), so detection is safe.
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

// Read the provider/model config for the main tutoring loop. The Codex provider resolves WITHOUT an
// API-key env var — its token is an OAuth credential pi reads from AuthStorage at call time (written
// by `tuitor login`), so this returns the `oauth` shape with no secret and never throws on a missing
// ANTHROPIC_API_KEY. Every other provider keeps the loud-at-startup key resolution. With no explicit
// TUITOR_AGENT_PROVIDER, resolveProvider auto-detects (Codex credential → openai-codex; else a key →
// anthropic; else a loud, actionable error) so a logged-in learner's daemon child finds Codex.
export function readProviderConfig(env: Record<string, string | undefined>): ProviderModelConfig {
  const provider = resolveProvider(env);
  const budgetRaw = env.TUITOR_AGENT_CONTEXT_BUDGET;
  const contextBudget = budgetRaw ? Number.parseInt(budgetRaw, 10) : DEFAULT_CONTEXT_BUDGET;
  if (provider === CODEX_PROVIDER) {
    const model = env.TUITOR_AGENT_MODEL ?? DEFAULT_CODEX_MODEL;
    const reasoningEffort = env.TUITOR_AGENT_REASONING_EFFORT ?? DEFAULT_REASONING_EFFORT;
    return ProviderModelConfig.parse({
      auth: "oauth",
      provider,
      model,
      contextBudget,
      reasoningEffort,
    });
  }
  const model = env.TUITOR_AGENT_MODEL ?? DEFAULT_MODEL;
  const apiKey = resolveKey(env, provider);
  // Reasoning effort is opt-in for key-based providers (left unset = the model's own default; the
  // field is then absent, not undefined); the Codex tutor loop defaults it to `high` above.
  const reasoningEffort = env.TUITOR_AGENT_REASONING_EFFORT;
  return ProviderModelConfig.parse({
    auth: "apiKey",
    provider,
    model,
    apiKey,
    contextBudget,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });
}

// The CLI pre-flight (v0.5 first-run robustness): verify the tutor provider RESOLVES before a live
// session spawns the agent and opens the alt-screen, so a never-configured learner gets the actionable
// setup message on stderr instead of an infinite "tutor is thinking" frame (the daemon's agent child
// would otherwise crash-loop on the unresolved provider with no error in the rendered frame). Throws
// readProviderConfig's own loud error (the same message the child would hit); the secret never leaves
// this object (the apiKey is read into memory and discarded — only the resolution is checked). Returns
// the resolved provider id (non-secret) for an optional confirmation line.
export function assertTutorConfigured(env: Record<string, string | undefined>): {
  provider: string;
} {
  return { provider: readProviderConfig(env).provider };
}

// Is a judge configured? The judge runs ONLY when an API key is present (prerequisites §3): tuitord
// supervises tuitor-judge only when this returns true, so a keyless deployment never spawns it and
// every explain-back simply defers to the learner (review never waits on a model). Reads the same
// provider key var as the tutor — the judge is the same provider, a cheaper model. The Codex
// provider has no key var registered, so a codex-only deployment returns false here cleanly: nothing
// tries to spawn the Anthropic judge (this task leaves the judge Anthropic-only; codex is the tutor
// loop only).
export function judgeConfigured(env: Record<string, string | undefined>): boolean {
  const provider = env.TUITOR_JUDGE_PROVIDER ?? env.TUITOR_AGENT_PROVIDER ?? DEFAULT_PROVIDER;
  const keyVar = API_KEY_ENV[provider];
  return keyVar !== undefined && (env[keyVar]?.length ?? 0) > 0;
}

// Read the judge's provider/model config (v0.2). Same provider+key as the tutor, a haiku-class
// model by default (DEFAULT_JUDGE_MODEL), env-overridable via TUITOR_JUDGE_MODEL. The context budget
// is irrelevant to the judge (it grades one explanation per call, no append-only conversation), so
// the tutor default is reused unchanged. Fails loud on a missing key, like the tutor config.
export function readJudgeConfig(env: Record<string, string | undefined>): ApiKeyConfig {
  const provider = env.TUITOR_JUDGE_PROVIDER ?? env.TUITOR_AGENT_PROVIDER ?? DEFAULT_PROVIDER;
  const model = env.TUITOR_JUDGE_MODEL ?? DEFAULT_JUDGE_MODEL;
  const apiKey = resolveKey(env, provider);
  return ApiKeyConfig.parse({
    auth: "apiKey",
    provider,
    model,
    apiKey,
    contextBudget: DEFAULT_CONTEXT_BUDGET,
  });
}

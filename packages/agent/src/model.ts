import {
  type AssistantMessage,
  type Context,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { UsageReport } from "@tuitor/schemas";
import { codexModelRuntime } from "./codex-auth";
import type { ProviderModelConfig } from "./config";

// The one place the tutor reaches a model (ADR-0011: one model per loop). pi's ModelRuntime gives a
// single request/response call per turn: no agent session, no session files, no idle cache warming —
// every model call is one the tutor loop made.

// One model request: the turn's whole context in, the model's reply out. The tutor depends on this
// shape only, so tests replace the model with a function.
export type ModelCall = (context: Context) => Promise<AssistantMessage>;

// The model runtime for the configured provider, branched on the config's discriminant (config.ts).
// An `oauth` provider (openai-codex) reads its token from the persistent auth.json that `tuitor login`
// wrote; pi refreshes it in place on expiry, so no secret is held by us at all. An `apiKey` provider
// (anthropic) rides an in-memory runtime key over an in-memory credential store — never written to
// auth.json (local-first; the key leaves the machine only as the provider call). Neither reads a
// models.json: the model comes from pi's built-in catalog.
async function modelRuntimeFor(
  config: ProviderModelConfig,
  dataDir: string,
): Promise<ModelRuntime> {
  if (config.auth === "oauth") return codexModelRuntime(dataDir);
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
  });
  await runtime.setRuntimeApiKey(config.provider, config.apiKey);
  return runtime;
}

// How long one model request may take. Live turns take 2–12 s; a stream that hangs (seen live: an
// open connection with no reply for 4+ minutes) aborts here, so the tutor retries once and then says
// so, and the lesson never waits forever.
const MODEL_TIMEOUT_MS = 60_000;

// The configured model as a ModelCall. Reasoning effort comes from config ("off" sends none).
export async function modelCallFor(
  config: ProviderModelConfig,
  dataDir: string,
): Promise<ModelCall> {
  const runtime = await modelRuntimeFor(config, dataDir);
  const model = runtime.getModel(config.provider, config.model);
  if (!model) throw new Error(`${config.provider}/${config.model} is not in pi's model catalog`);
  const effort = config.reasoningEffort;
  return (context) =>
    runtime.completeSimple(model, context, {
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      ...(effort && effort !== "off" ? { reasoning: effort } : {}),
    });
}

// One tiny live request to the configured model: `tuitor doctor`'s proof that this account may use it.
// The catalog alone is not enough — a ChatGPT account refused gpt-5.5 (HTTP 400) while it was in the
// catalog and doctor said "good to go". Reports ok + a short detail, never a token.
export async function probeModel(
  config: ProviderModelConfig,
  dataDir: string,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const runtime = await modelRuntimeFor(config, dataDir);
    const model = runtime.getModel(config.provider, config.model);
    if (!model) {
      return {
        ok: false,
        detail: `${config.provider}/${config.model} is not in pi's model catalog`,
      };
    }
    const started = Date.now();
    const reply = await runtime.completeSimple(
      model,
      { messages: [{ role: "user", content: "Reply with the word OK.", timestamp: started }] },
      { maxTokens: 64, reasoning: "minimal" },
    );
    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      return { ok: false, detail: reply.errorMessage ?? `the request ended: ${reply.stopReason}` };
    }
    return { ok: true, detail: `answered in ${((Date.now() - started) / 1000).toFixed(1)} s` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

// The provider's measured usage for one reply, as the daemon's reportUsage takes it. costUsd is left
// out when pi could not price the model, so the meter shows tokens only rather than a fake $0.
export function usageOf(reply: AssistantMessage): UsageReport {
  const u = reply.usage;
  return {
    inputTokens: u.input,
    outputTokens: u.output,
    ...(u.cost.total > 0 ? { costUsd: u.cost.total } : {}),
    cacheReadTokens: u.cacheRead,
    cacheWriteTokens: u.cacheWrite,
  };
}

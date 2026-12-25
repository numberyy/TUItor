import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { UsageReport } from "@tuitor/schemas";
import { codexModelRuntime, loadPi } from "./codex-auth";
import type { ProviderModelConfig } from "./config";
import { PartialExplainExtractor } from "./stream-parser";

// The one place the tutor reaches a model (ADR-0011: one model per loop). pi's ModelRuntime gives a
// single request/response call per turn: no agent session, no session files, no idle cache warming —
// every model call is one the tutor loop made.

// Live streaming events emitted during a model call (never stored in SQLite).
export type ModelStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "explain_delta"; delta: string }
  | { type: "status"; label: string };

// One model request: the turn's whole context in, the model's reply out, with optional live
// streaming events along the way. The tutor depends on this shape only, so tests replace the
// model with a function. It throws SignInRejected when only a new sign-in or another key can help.
export type ModelCall = (
  context: Context,
  onEvent?: (event: ModelStreamEvent) => void,
) => Promise<AssistantMessage>;

// The model server rejected the sign-in: the stored ChatGPT login or the API key. The message is the
// server's reason and `fix` the step that helps. A token can be rejected before its stored expiry (seen
// live), and pi refreshes only on that expiry, so a second request fails the same way.
export class SignInRejected extends Error {
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(message);
  }
}

// pi's own text for a refresh the server rejected. It carries no status or code on the reply, and a
// refresh that failed on the network ("token refresh error") is not a rejection.
const REFRESH_REJECTED = /token refresh failed \(40[013]\)/;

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
  const [{ ModelRuntime }, { InMemoryCredentialStore }] = await Promise.all([
    loadPi(),
    import("@earendil-works/pi-ai"),
  ]);
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
  });
  await runtime.setRuntimeApiKey(config.provider, config.apiKey);
  return runtime;
}

// How long one model request may take. Live turns take 2–12 s; a stream that hangs (seen live: an
// open connection with no reply for 4+ minutes) aborts here, so the tutor retries once and then says
// so, and neither the lesson nor `tuitor doctor` waits forever.
const MODEL_TIMEOUT_S = 60;

// The configured model as a ModelCall. Reasoning effort comes from config ("off" sends none).
// Passing `sessionId` enables provider session-based prompt-cache routing (OpenAI prompt_cache_key).
export async function modelCallFor(
  config: ProviderModelConfig,
  dataDir: string,
  sessionId?: string,
): Promise<ModelCall> {
  const runtime = await modelRuntimeFor(config, dataDir);
  const model = runtime.getModel(config.provider, config.model);
  if (!model) throw new Error(`${config.provider}/${config.model} is not in pi's model catalog`);
  const effort = config.reasoningEffort;
  return (context, onEvent) =>
    request(
      config,
      runtime,
      model,
      context,
      {
        ...(effort && effort !== "off" ? { reasoning: effort } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
      onEvent,
    );
}

async function request(
  config: ProviderModelConfig,
  runtime: ModelRuntime,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  onEvent?: (event: ModelStreamEvent) => void,
): Promise<AssistantMessage> {
  const signal = AbortSignal.timeout(MODEL_TIMEOUT_S * 1000);
  let status: number | undefined;
  const stream = runtime.streamSimple(model, context, {
    ...options,
    signal,
    onResponse: (response) => {
      status = response.status;
    },
  });
  let reply: AssistantMessage;
  if (onEvent) {
    let extractor: PartialExplainExtractor | undefined;
    let reasoningNoted = false;
    for await (const ev of stream) {
      if (ev.type === "text_delta" && ev.delta.length > 0) {
        onEvent({ type: "text_delta", delta: ev.delta });
      } else if (ev.type === "thinking_start" && !reasoningNoted) {
        reasoningNoted = true;
        onEvent({ type: "status", label: "Thinking…" });
      } else if (ev.type === "toolcall_start") {
        extractor = new PartialExplainExtractor(
          (delta) => onEvent({ type: "explain_delta", delta }),
          (label) => onEvent({ type: "status", label }),
        );
      } else if (ev.type === "toolcall_delta" && ev.delta.length > 0) {
        if (!extractor) {
          extractor = new PartialExplainExtractor(
            (delta) => onEvent({ type: "explain_delta", delta }),
            (label) => onEvent({ type: "status", label }),
          );
        }
        extractor.push(ev.delta);
      }
    }
    reply = await stream.result();
  } else {
    reply = await stream.result();
  }
  const problem = reply.errorMessage ?? "";
  if (status === 401 || (config.auth === "oauth" && REFRESH_REJECTED.test(problem))) {
    throw new SignInRejected(
      problem,
      config.auth === "oauth"
        ? "Run `tuitor login` to sign in again."
        : `Set ${config.keyVar} to a key that works; if you set it after the daemon started, run \`tuitor stop\` first.`,
    );
  }
  if (problem && signal.aborted) {
    return { ...reply, errorMessage: `no reply in ${MODEL_TIMEOUT_S} s` };
  }
  return reply;
}

export type ModelCheck = { ok: boolean; detail: string; fix?: string };

// One tiny live request to the configured model: `tuitor doctor`'s proof that this account may use it.
// The catalog alone is not enough — a ChatGPT account refused gpt-5.5 (HTTP 400) while it was in the
// catalog and doctor said "good to go". Reports ok + a short detail, never a token, and whether the
// server rejected the sign-in rather than the model.
export async function probeModel(
  config: ProviderModelConfig,
  dataDir: string,
): Promise<ModelCheck> {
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
    const reply = await request(
      config,
      runtime,
      model,
      { messages: [{ role: "user", content: "Reply with the word OK.", timestamp: started }] },
      { maxTokens: 64, reasoning: "minimal" },
    );
    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      return { ok: false, detail: reply.errorMessage ?? `the request ended: ${reply.stopReason}` };
    }
    return { ok: true, detail: `answered in ${((Date.now() - started) / 1000).toFixed(1)} s` };
  } catch (e) {
    return {
      ok: false,
      detail: e instanceof Error ? e.message : String(e),
      ...(e instanceof SignInRejected ? { fix: e.fix } : {}),
    };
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

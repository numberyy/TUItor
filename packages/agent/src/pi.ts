import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  type ContextEvent,
  type CreateAgentSessionResult,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type Digest,
  type DispatchResponse,
  TOOL_HISTORY_VERSION,
  type ToolHistoryEntry,
} from "@tuitor/schemas";
import { codexModelRuntime } from "./codex-auth";
import type { ProviderModelConfig } from "./config";
import {
  type AssembledMessage,
  assemble,
  ContextBudgetError,
  type ConversationEntry,
  compact,
  type FrozenContext,
  renderDigest,
} from "./context";
import type { AgentPort, DispatchMove, EmitTurnMove } from "./port";
import { PEDAGOGY_PROMPT } from "./prompt";
import { callTool, type TutoringTool, tutoringToolsFor, WEB_SEARCH_PROVIDER } from "./tools";
import { zodToTypebox } from "./typebox";

// The pi adapter (ADR-0002, ADR-0017; doc 6 §6): the AgentPort implementation backed by pi's
// `createAgentSession`. It is the *only* module that imports pi. Three seams meet here, and
// nowhere else:
//   1. Tools: our Zod tutoring tools (tools.ts) become pi typebox ToolDefinitions; pi's own
//      coding tools are never registered (noTools:"all"). A tool's execute validates the model's
//      arguments Zod-side (the checkpoint), emits the Dispatch move through the injected `emit`,
//      and hands the DispatchResponse back to the model as the tool result — so a Refusal reaches
//      the model as a normal answer carrying its permitted alternatives.
//   2. Context: the ContextAssembler (context.ts) owns the cache-safe message layout; pi's
//      `context` hook is the one-line adapter that swaps pi's messages for ours (doc 6 §6). Our
//      `system` injections render on the provider's cache-safe path (a leading system block;
//      mid-conversation system blocks fold into text where the provider has no native slot — the
//      designed text-block fallback).
//   3. Session files: pi's SessionManager writes the model-layer JSONL under our data dir, so a
//      respawned agent warm-resumes from it plus Registrar state (ADR-0017). The Journal stays
//      the harness-layer source of truth; these two records are intentionally separate (doc 6 §3).
//
// Provider/model config is env-driven (config.ts); exactly one model runs in this loop
// (ADR-0011). For an apiKey provider the key is passed to pi in-memory and never written by us; for
// an OAuth provider (openai-codex) pi reads the token from the auth.json `tuitor login` wrote and
// refreshes it in place (codex-auth.ts) — either way no secret outlives the provider call by our hand.

// How a tutoring tool reaches the daemon: emit one Dispatch move as the agent caller, await its
// response. In production this is the agent client's emitMove bound to the live connection; in
// tests it is a recording stub — the seam never knows the difference, which is what makes the
// adapter testable with zero processes.
export type EmitMove = (move: DispatchMove) => Promise<DispatchResponse>;

// pi's built-in tool names, excluded from a tutoring session so the model can never call them
// (ADR-0002). This is the full built-in set pi advertises by default (read/bash/edit/write plus
// the read-only extras), dropped from the registry; adding a future built-in adds a name here.
const PI_CODING_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

// Map one tutoring tool to a pi ToolDefinition. The parameters are converted to typebox at the
// seam (typebox.ts); execute re-validates Zod-side (callTool) so a payload pi's typebox waved
// through is still a clean refusal, emits the move, and renders the DispatchResponse back to the
// model as text. A Refusal is returned as content, not thrown: the model must see it to follow
// the permitted alternative (CONTEXT: Refusal is correct behavior, not an error).
function toPiTool(t: TutoringTool, emit: EmitMove): ToolDefinition {
  return {
    name: t.method,
    label: t.method,
    description: t.description,
    parameters: zodToTypebox(t.params),
    async execute(_callId, params) {
      let move: DispatchMove;
      try {
        move = callTool(t, params);
      } catch (e) {
        // The Zod checkpoint rejected the model's arguments. Hand the model the validation
        // error as a tool result so it can correct itself — never crash the turn.
        return {
          content: [{ type: "text", text: `invalid arguments: ${(e as Error).message}` }],
          details: undefined,
        };
      }
      const response = await emit(move);
      return {
        content: [{ type: "text", text: JSON.stringify(response.result) }],
        details: response,
      };
    },
  } as ToolDefinition;
}

// Build the tutoring tool set as pi ToolDefinitions for this session's provider. This is the only set
// the model sees; pi's read/bash/edit/write are disabled at session creation. Provider-gated tools
// (web_search) are included only when the provider hosts them (tutoringToolsFor), so a non-codex
// session never sees web search — it simply isn't advertised (G8: degrade silently, never a hard dep).
// The set MUST match buildFrozenContext's so the frozen prefix advertises exactly what is callable.
export function buildTutoringToolDefs(emit: EmitMove, provider: string): ToolDefinition[] {
  return tutoringToolsFor(provider).map((t) => toPiTool(t, emit));
}

// A measured per-turn usage report (v0.2 cost meter; prerequisites "cost meter"). pi exposes the
// provider's REAL usage on each assistant turn (input/output token counts and a computed cost), so
// this carries measured numbers, not estimates — there is no honesty gap. costUsd is omitted when
// the turn reports no cost (an adapter/model pi could not price), so the meter shows tokens only
// rather than a fabricated $0. cacheReadTokens/cacheWriteTokens carry the provider's prompt-cache
// telemetry — the MEASUREMENT of ADR-0011's frozen-prefix economics (`tuitor doctor` reads them
// off the journaled reportUsage rows); both are omitted — never 0 — when the payload exposes no
// cache fields, so "no telemetry" stays distinguishable from "cache never hit".
export type TurnUsage = {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

// Bind a `turn_end` hook that lifts the assistant turn's usage out of pi and hands it to `onUsage`
// (the wake-loop caller forwards it to the daemon's reportUsage route). Reading pi's measured usage
// off the AssistantMessage is the cost meter's substrate (doc 6 §6 budget tracking made visible). A
// turn whose message is not an assistant message, or carries no usage, reports nothing — never a
// guessed number. This is a SEPARATE extension factory from the context hook, so the cache-safe
// context layout is untouched (ADR-0011): registering a usage observer adds no bytes to the prefix.
export function usageReportExtension(
  onUsage: (usage: TurnUsage) => void,
): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("turn_end", (event) => {
      const message = event.message as { role?: string; usage?: PiUsage };
      if (message.role !== "assistant" || !message.usage) return;
      const u = message.usage;
      onUsage({
        inputTokens: u.input,
        outputTokens: u.output,
        costUsd: u.cost?.total,
        // Cache telemetry is forwarded only when the payload actually carries a number — an adapter
        // whose usage has no cache fields reports NOTHING here (not 0), so the doctor's cache
        // section can say "provider reports no cache telemetry" instead of faking a 0%-hit number.
        ...(typeof u.cacheRead === "number" ? { cacheReadTokens: u.cacheRead } : {}),
        ...(typeof u.cacheWrite === "number" ? { cacheWriteTokens: u.cacheWrite } : {}),
      });
    });
  };
}

// pi's measured usage shape (a subset of pi-ai's Usage — the fields the meter reads). Kept local so
// pi-ai stays out of this module's type surface, the same posture the model cast takes below.
// cacheRead/cacheWrite are typed optional here even though pi-ai declares them required: this type
// describes what we READ off an untyped event payload, and a third-party adapter's usage block may
// omit them — the meter must observe that honestly (report nothing) rather than assume pi's typings.
type PiUsage = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total: number };
};

// THINKING-TRACES: how often (ms) the agent flushes the accumulated reasoning text to the daemon. pi
// streams thinking_delta per chunk; flushing each one would put a socket message per token. Accumulating
// and flushing at most once per window keeps the socket at a few updates/sec — the trace scrolls live
// without flooding the wire. The trailing flush on thinking_end always lands the final text.
const TRACE_FLUSH_MS = 300;
// The accumulator is bounded to a trailing window so a long reasoning block never re-sends an
// ever-growing prefix every window (the renderer only shows the last few lines anyway). Trimmed to a
// line boundary so a flush carries whole lines. Reasoning is transient chrome, never the full record.
const TRACE_MAX_CHARS = 1000;

// The injectable timer seam for the trace throttle (THINKING-TRACES). `schedule(fn, ms)` runs `fn`
// after `ms` and returns a handle; `clear(handle)` cancels it. The runtime default wraps
// setTimeout/clearTimeout; a test stands a controllable one in (capture `fn`, fire it by hand, assert
// `clear` was called → no leaked timer). Mirrors the Shell's ShellTicker seam.
export type TraceTimer = {
  schedule(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const REAL_TRACE_TIMER: TraceTimer = {
  schedule: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

// The reasoning-trace throttle (THINKING-TRACES). Accumulates the model's streamed thinking text and
// flushes the WHOLE accumulated string via `emit` at most once per TRACE_FLUSH_MS, plus once on
// thinking_end — so the daemon (and the renderer beyond it) sees a few updates/sec, never one per token.
// Reset on thinking_start (a fresh reasoning block starts clean). The clock + timer are injected so the
// throttle is unit-testable with no real sleep (a test drives a fake clock and fires the timer by hand),
// and a wall-clock throttle in the AGENT process is fine for determinism: traces are non-deterministic
// model output that is NOT journaled, so the throttle never affects the journaled move sequence or
// replay (the daemon adds no clock to the push). `dispose()` cancels any pending timer — no leak on
// session end.
export class TraceThrottle {
  private accumulated = "";
  private lastFlushMs = Number.NEGATIVE_INFINITY;
  private pending: unknown;
  constructor(
    private readonly emit: (text: string) => void,
    private readonly now: () => number = () => Date.now(),
    private readonly timer: TraceTimer = REAL_TRACE_TIMER,
  ) {}

  // A fresh reasoning block: drop the prior accumulator and any pending flush so a new block never
  // forwards the previous one's tail.
  start(): void {
    this.cancelPending();
    this.accumulated = "";
    this.lastFlushMs = Number.NEGATIVE_INFINITY;
  }

  // One streamed reasoning chunk. Append it, then flush immediately if the window has elapsed since the
  // last flush; otherwise schedule a single trailing flush at the window boundary (coalescing every
  // chunk that arrives before it into one update).
  delta(text: string): void {
    this.accumulated += text;
    // Keep only the trailing window (whole lines) — bounds memory and the per-flush payload so a long
    // block stays O(n), not O(n²), on the wire; the renderer shows only the last few lines regardless.
    if (this.accumulated.length > TRACE_MAX_CHARS) {
      const cut = this.accumulated.length - TRACE_MAX_CHARS;
      const nl = this.accumulated.indexOf("\n", cut);
      this.accumulated = this.accumulated.slice(nl === -1 ? cut : nl + 1);
    }
    if (this.now() - this.lastFlushMs >= TRACE_FLUSH_MS) {
      // A stale trailing flush from an in-window delta would re-emit the same text — cancel it first.
      this.cancelPending();
      this.flush();
    } else if (this.pending === undefined) {
      this.pending = this.timer.schedule(() => {
        this.pending = undefined;
        this.flush();
      }, TRACE_FLUSH_MS);
    }
  }

  // The reasoning block ended: cancel any pending trailing flush and forward the final accumulated text
  // once, so the last delta always lands even if it arrived inside the window.
  end(): void {
    this.cancelPending();
    if (this.accumulated.length > 0) this.flush();
  }

  // Cancel a pending trailing flush on session teardown so the timer never outlives the session (no
  // leaked timer). Idempotent.
  dispose(): void {
    this.cancelPending();
  }

  private flush(): void {
    if (this.accumulated.length === 0) return;
    this.lastFlushMs = this.now();
    this.emit(this.accumulated);
  }

  private cancelPending(): void {
    if (this.pending !== undefined) {
      this.timer.clear(this.pending);
      this.pending = undefined;
    }
  }
}

// One streamed assistant-message event as it arrives on pi's `message_update` hook (THINKING-TRACES).
// pi surfaces the model's token-by-token reasoning through this event's `assistantMessageEvent`, whose
// `type` discriminates thinking_start/thinking_delta/thinking_end; `delta` carries one reasoning chunk.
// Kept local so pi-ai stays out of this module's type surface, the same posture PiUsage takes.
type PiStreamEvent = {
  assistantMessageEvent?: { type?: string; delta?: string };
};

// Bind a `message_update` hook that forwards the model's live reasoning to `emitTrace`, throttled by a
// TraceThrottle (THINKING-TRACES). pi streams the reasoning as thinking_start/thinking_delta/thinking_end
// on the streamed assistantMessageEvent; this accumulates the deltas and flushes the accumulated text at
// most ~every TRACE_FLUSH_MS (plus once on thinking_end), resetting on thinking_start. A SEPARATE
// extension factory from the context hook, so the cache-safe prefix is untouched (ADR-0011): a reasoning
// trace is transient side-channel chrome, never a journaled move and never in the frozen context. The
// throttle is returned alongside so the caller disposes it on session end (no leaked timer). Registered
// only when an emitTrace sink is wired (production); omitted by tests that don't exercise it.
//
// When an `emitText` sink is also wired (progress-UX §6), the SAME hook routes the model's streaming
// FINAL prose — pi's text_start/text_delta/text_end discriminants, which today are dropped — into a SECOND
// TraceThrottle instance (the class verbatim, same window discipline) → emitText. The two throttles are
// independent (one for thinking, one for prose); both are returned so the caller disposes both on session
// end. Still ONE extension factory, registered on the same separate-factory footing — so the cache-safe
// prefix stays byte-identical whether or not the prose sink is wired (ADR-0011).
export function traceForwardExtension(
  emitTrace: (text: string) => void,
  now?: () => number,
  timer?: TraceTimer,
  emitText?: (text: string) => void,
): { factory: (pi: ExtensionAPI) => void; throttle: TraceThrottle; textThrottle?: TraceThrottle } {
  const throttle = new TraceThrottle(emitTrace, now, timer);
  const textThrottle = emitText ? new TraceThrottle(emitText, now, timer) : undefined;
  const factory = (pi: ExtensionAPI) => {
    pi.on("message_update", (event) => {
      const ev = (event as PiStreamEvent).assistantMessageEvent;
      if (!ev) return;
      if (ev.type === "thinking_start") throttle.start();
      else if (ev.type === "thinking_delta") throttle.delta(ev.delta ?? "");
      else if (ev.type === "thinking_end") throttle.end();
      else if (textThrottle) {
        if (ev.type === "text_start") textThrottle.start();
        else if (ev.type === "text_delta") textThrottle.delta(ev.delta ?? "");
        else if (ev.type === "text_end") textThrottle.end();
      }
    });
  };
  return { factory, throttle, textThrottle };
}

// Bind a tool-execution hook that forwards a tool-call row to `emitToolActivity` (progress-UX §6). pi fires
// tool_execution_start when a tool begins and tool_execution_end when it finishes; this maps each to one
// CanvasOp payload (phase start → adds/locates the row by `id`; phase end → stamps ok + duration), keyed by
// the tool-call id so the row mutates in place rather than stacking. The journaled move stays the tool's
// own `toPiTool.execute` Dispatch call — this op is a transient MIRROR, never a tutoring move and never in
// the frozen context. A SEPARATE extension factory (ADR-0011): registering it adds no bytes to the prefix.
// We time the row in-process (start_ms per id → elapsed at end) since pi's end event carries no duration.
export function toolActivityExtension(
  emitToolActivity: (op: {
    phase: "start" | "end";
    id: string;
    name: string;
    summary?: string;
    ok?: boolean;
    ms?: number;
  }) => void,
  now: () => number = () => Date.now(),
): (pi: ExtensionAPI) => void {
  const startedAt = new Map<string, number>();
  return (pi) => {
    pi.on("tool_execution_start", (event) => {
      const e = event as { toolCallId: string; toolName: string };
      startedAt.set(e.toolCallId, now());
      emitToolActivity({ phase: "start", id: e.toolCallId, name: e.toolName });
    });
    pi.on("tool_execution_end", (event) => {
      const e = event as { toolCallId: string; toolName: string; isError: boolean };
      const began = startedAt.get(e.toolCallId);
      startedAt.delete(e.toolCallId);
      emitToolActivity({
        phase: "end",
        id: e.toolCallId,
        name: e.toolName,
        ok: !e.isError,
        ...(began !== undefined ? { ms: now() - began } : {}),
      });
    });
  };
}

// The ContextAssembler bound as pi's `context` hook (doc 6 §6 "a one-line adapter over it"). On
// every LLM call pi hands us its messages; we ignore them and return the assembler's exact array,
// rebuilt from the frozen context + the conversation the adapter tracks. The frozen prefix stays
// byte-identical across turns because FrozenContext never mutates (ADR-0011). Returning the
// assembled messages — not editing pi's in place — is what keeps the cached prefix intact.
export function tutorContextExtension(
  frozen: FrozenContext,
  conversation: ConversationEntry[],
  budgetTokens: number,
): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("context", (event) => {
      const { messages } = assemble(frozen, conversation, budgetTokens);
      // Carry the CURRENT wake's tool calls + results — everything pi has accumulated in its live
      // transcript since the last user (Digest) prompt — appended after the assembled context.
      // Without this the model never sees its own in-turn moves (the context hook fires on every
      // step of the agentic loop and otherwise returns the same static array each time), so it
      // cannot tell it already opened an activity and loops forever re-issuing the same call. The
      // tool messages are pi's own AgentMessages, returned verbatim so tool-call/result ids stay
      // linked for the provider. Cross-turn memory stays the Digests (ADR-0011) — earlier wakes'
      // tool logs are deliberately NOT carried, so the cached prefix never grows with raw tool
      // history; only the in-flight turn's tail rides along.
      return { messages: [...messages.map(toPiMessage), ...inTurnToolTail(event.messages)] };
    });
  };
}

// The trailing messages in pi's live transcript after the last user (Digest) prompt: the assistant
// tool-call + tool-result messages of the in-flight wake. Empty on the first LLM call of a wake (no
// tool calls yet). Returned as pi's own AgentMessages so the provider keeps tool ids linked.
export function inTurnToolTail(messages: ContextEvent["messages"]): ContextEvent["messages"] {
  let lastUser = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "user") lastUser = i;
  }
  return messages.slice(lastUser + 1);
}

// The loud budget guard for the live path. pi *swallows* errors thrown inside its `context` hook
// (it falls back to its own messages rather than propagating), so the budget check cannot rely on
// the hook to fail loud — that would be exactly the silent degradation ADR-0011 forbids. Instead
// the wake-loop caller invokes this before each `prompt()`: assemble() throws ContextBudgetError
// (naming compact()) if the context would exceed the budget, and that throw propagates to the
// caller, never into pi's swallowing hook. The context hook still re-assembles to produce the
// messages; this is the duplicate-but-loud check that owns the failure.
export function assertContextFits(deps: PiSessionDeps): void {
  assemble(deps.frozen, deps.conversation, deps.config.contextBudget);
}

// Map one assembled message onto a pi UserMessage. v0.1 uses the text-block fallback uniformly:
// our `system` role (the frozen prefix head and the appended Digest injections) has no native
// mid-conversation slot on every provider, so it folds into a user block tagged `[system]`; an
// `assistant` entry folds the same way tagged `[assistant]`. The timestamp is fixed at 0 so the
// injected array is deterministic — the byte-identical-prefix guarantee lives in the assembler's
// `prefix` (context.ts), not in pi's per-message timestamps. The native mid-conversation system
// path is the v0.2 upgrade (doc 6 §6) once a provider that exposes it is wired.
function toPiMessage(m: AssembledMessage): { role: "user"; content: string; timestamp: number } {
  const text = m.role === "user" ? m.text : `[${m.role}]\n${m.text}`;
  return { role: "user", content: text, timestamp: 0 };
}

// What the pi adapter needs from outside: the env-driven config, the data dir for session files,
// and the emit callback that carries tutoring moves to the daemon. The frozen context + the
// (mutable, append-only) conversation are the assembler's inputs; the adapter owns neither's
// content, only their wiring into pi.
export type PiSessionDeps = {
  config: ProviderModelConfig;
  dataDir: string;
  emit: EmitMove;
  frozen: FrozenContext;
  conversation: ConversationEntry[];
  // The pi model runtime config.provider/model resolve through. Production omits it (built from the
  // config's auth, modelRuntimeFor); the zero-token test injects a runtime with pi's faux provider
  // registered, so the whole adapter — tools, context hook, session files — runs with no API call.
  modelRuntime?: ModelRuntime;
  // The cost-meter sink (v0.2): called with each assistant turn's measured usage. The wake loop
  // forwards it to the daemon's reportUsage route. Omitted by tests that don't exercise the meter.
  onUsage?: (usage: TurnUsage) => void;
  // The reasoning-trace sink (THINKING-TRACES): called with the model's throttled, accumulated thinking
  // text. The wake loop forwards it to the daemon's agentTrace route (a transient side channel — never a
  // journaled move, never in the frozen context). Omitted by tests/sessions that don't render traces.
  emitTrace?: (text: string) => void;
  // The streaming-prose sink (progress-UX §6): the model's throttled FINAL prose tail, forwarded to the
  // daemon's agentText route — same transient side channel as emitTrace. Wired only when emitTrace is too
  // (both ride the one message_update factory). Omitted by tests/sessions that don't render the prose tail.
  emitText?: (text: string) => void;
  // The tool-activity sink (progress-UX §6): one row per tool call (phase start→end), forwarded to the
  // daemon's agentTool route. A transient MIRROR of the journaled tool call, never a move. Omitted when the
  // progress tree is not rendered.
  emitToolActivity?: (op: {
    phase: "start" | "end";
    id: string;
    name: string;
    summary?: string;
    ok?: boolean;
    ms?: number;
  }) => void;
  // The injected clock + timer for the trace throttle (THINKING-TRACES), so the throttle is testable with
  // no real sleep. Production omits both (real Date.now / setTimeout). traceNow also clocks the tool-row
  // durations so the tool-activity factory is deterministic under the same injected clock.
  traceNow?: () => number;
  traceTimer?: TraceTimer;
};

// The frozen context the assembler and pi both build from. The profile snapshot is captured once
// at session start (ADR-0011); the tools are advertised to the assembler's prefix as name +
// description + typebox schema, so the prefix reflects exactly what the model can call.
// The tools advertised in the prefix are this session's provider-gated set (G8): web_search is in the
// prefix only when the provider hosts it, so the frozen prefix reflects EXACTLY what the model may call
// (ADR-0011 honesty). The set is fixed for the session (one provider per loop), so the prefix stays
// byte-identical across the session's turns; it legitimately differs across providers (different
// callable set). Defaults to the codex provider so the no-arg test callers see the full set.
export function buildFrozenContext(
  profileSnapshot: string,
  provider = WEB_SEARCH_PROVIDER,
): FrozenContext {
  return {
    systemPrompt: PEDAGOGY_PROMPT,
    profileSnapshot,
    tools: tutoringToolsFor(provider).map((t) => ({
      name: t.method,
      description: t.description,
      parameters: zodToTypebox(t.params),
    })),
  };
}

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
  const runtime = await catalogRuntime();
  await runtime.setRuntimeApiKey(config.provider, config.apiKey);
  return runtime;
}

// A credential-less runtime over pi's built-in model catalog only.
function catalogRuntime(): Promise<ModelRuntime> {
  return ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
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

// Create the pi-backed AgentSession with our tutoring tools and model. pi's coding tools are
// disabled (noTools:"all"); the model comes from env config (one model, ADR-0011); the session
// JSONL lives under our data dir so a respawned agent warm-resumes from it. The API key is passed
// in-memory via the provider call config and never written by us.
export async function createPiSession(
  deps: PiSessionDeps,
): Promise<CreateAgentSessionResult & { disposeTrace?: () => void }> {
  const modelRuntime = deps.modelRuntime ?? (await modelRuntimeFor(deps.config, deps.dataDir));
  const model = modelRuntime.getModel(deps.config.provider, deps.config.model);
  if (!model) {
    throw new Error(
      `model not found: ${deps.config.provider}/${deps.config.model}. ` +
        `Check TUITOR_AGENT_PROVIDER / TUITOR_AGENT_MODEL against the built-in model list.`,
    );
  }
  // The reasoning-trace forwarder (THINKING-TRACES), wired only when a sink is given. A SEPARATE
  // extension factory from the context hook, so the cache-safe prefix is untouched (ADR-0011): a trace
  // is transient side-channel chrome, never in the frozen context. The throttle is held so the session's
  // disposeTrace can cancel any pending flush on teardown (no leaked timer). When emitText is also wired
  // (progress-UX §6), the same factory routes the model's streaming prose into a second throttle.
  const trace = deps.emitTrace
    ? traceForwardExtension(deps.emitTrace, deps.traceNow, deps.traceTimer, deps.emitText)
    : undefined;
  // The tool-activity forwarder (progress-UX §6), wired only when a sink is given. A SEPARATE extension
  // factory (ADR-0011): it observes tool execution and adds no bytes to the frozen prefix. It owns no
  // timer (the row durations are clocked off traceNow), so it needs no teardown.
  const toolActivity = deps.emitToolActivity
    ? toolActivityExtension(deps.emitToolActivity, deps.traceNow)
    : undefined;
  // The resource loader carries our two layout inputs into pi: the pedagogy prompt as pi's
  // system prompt (the frozen-prefix head — the rules live in the Registrar, not here), and the
  // ContextAssembler bound as the `context` hook (extensionFactories) so every LLM call uses our
  // exact cache-safe layout (doc 6 §6, ADR-0011). Disk discovery is off (noExtensions et al.) so
  // a tutoring session loads no arbitrary project extension, skill, or context file — only our
  // wiring. The conversation array is the assembler's append-only store; the adapter's caller
  // appends learner/tutor turns and Digests to it.
  const resourceLoader = new DefaultResourceLoader({
    cwd: deps.dataDir,
    agentDir: deps.dataDir,
    systemPrompt: deps.frozen.systemPrompt,
    extensionFactories: [
      tutorContextExtension(deps.frozen, deps.conversation, deps.config.contextBudget),
      // The cost-meter observer (v0.2), registered only when a sink is wired. A separate factory
      // from the context hook so the cache-safe prefix is untouched (ADR-0011).
      ...(deps.onUsage ? [usageReportExtension(deps.onUsage)] : []),
      // The reasoning-trace observer (THINKING-TRACES), same separate-factory posture (ADR-0011).
      ...(trace ? [trace.factory] : []),
      // The tool-activity observer (progress-UX §6), same separate-factory posture (ADR-0011).
      ...(toolActivity ? [toolActivity] : []),
    ],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const sessionDir = `${deps.dataDir}/pi-sessions`;
  const result = await createAgentSession({
    // pi reads its own config only from TUItor's data dir and in-memory settings — never the
    // learner's ~/.pi/agent or the process cwd — so a personal pi setup cannot change the tutor.
    // Cache warming (pi re-sending the prompt while the learner is idle, to keep the provider's
    // cache alive) is off: every model call is one the tutor loop made.
    cwd: deps.dataDir,
    agentDir: deps.dataDir,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
    model,
    // Disable pi's built-in coding tools and exclude them outright, so the model sees ONLY our
    // tutoring tools (ADR-0002: "pi's coding tools not registered"). `noTools:"builtin"` keeps
    // customTools active while suppressing read/bash/edit/write; excludeTools drops them from the
    // registry entirely, including the extras (grep/find/ls), so none can ever be advertised.
    noTools: "builtin",
    excludeTools: PI_CODING_TOOLS,
    customTools: buildTutoringToolDefs(deps.emit, deps.config.provider),
    // Reasoning effort (the Codex tutor defaults to "low" for fast turns, config.ts; raise via
    // TUITOR_AGENT_REASONING_EFFORT). pi clamps it to the model's supported thinking levels and maps
    // it to the provider's reasoning-effort param; omitted →
    // pi uses the model's own default. The faux test model ignores it.
    ...(deps.config.reasoningEffort ? { thinkingLevel: deps.config.reasoningEffort } : {}),
    modelRuntime,
    resourceLoader,
    sessionManager: SessionManager.create(deps.dataDir, sessionDir),
  });
  // Carry the trace throttles' teardown out so the wake loop cancels any pending flush on shutdown (no
  // leaked timer); undefined when no trace sink was wired. Both the thinking throttle and the prose
  // throttle (when emitText was wired) are disposed together (progress-UX §6 — join disposal).
  return trace
    ? {
        ...result,
        disposeTrace: () => {
          trace.throttle.dispose();
          trace.textThrottle?.dispose();
        },
      }
    : result;
}

// The connection-bound emitters the pi adapter needs from the agent process, each parameterized
// by the wake's `nowMs` (the shared loop owns the clock — pi no longer keeps its own monotonic
// counter). `move` carries a tutoring tool call to the daemon (the agent caller) and returns the
// DispatchResponse for the model; the four transient sinks (trace/text/tool/usage) are
// fire-and-forget side channels (never journaled, never in the frozen context). In production
// these are the agent client's emitMove/emitTrace/emitText/emitToolActivity bound to the live
// connection; a test injects recording stubs, so the whole pi port runs with no socket.
export type PiConnEmitters = {
  move: (call: DispatchMove["call"], nowMs: number) => Promise<DispatchResponse>;
  trace?: (text: string, nowMs: number) => void;
  text?: (text: string, nowMs: number) => void;
  toolActivity?: (
    op: {
      phase: "start" | "end";
      id: string;
      name: string;
      summary?: string;
      ok?: boolean;
      ms?: number;
    },
    nowMs: number,
  ) => void;
  usage?: (usage: TurnUsage, nowMs: number) => void;
};

// What createPiAgent needs to stand up the pi port: the provider/model config, the data dir for
// session files, the once-frozen profile snapshot (ADR-0011), and the connection-bound emitters.
// A test injects `modelRuntime` (with pi's faux provider) and `traceNow`/`traceTimer` exactly as
// PiSessionDeps does.
export type PiAgentDeps = {
  config: ProviderModelConfig;
  dataDir: string;
  profileSnapshot: string;
  emitters: PiConnEmitters;
  modelRuntime?: ModelRuntime;
  traceNow?: () => number;
  traceTimer?: TraceTimer;
};

// The one-line recovery re-prompt (audit P0-6). Fed back to the model when a wake mounted nothing and
// produced no prose — the model's failed tool call (a Zod validation error or a Registrar Refusal) is
// already in its in-turn transcript, so this only has to tell it to repair and finish with something on
// screen. Kept terse: it is a transient turn message, never the frozen prefix.
const RECOVERY_NUDGE =
  "Your last move did not put anything on the learner's screen (a tool call failed or was refused). " +
  "Read the error in your previous tool result, fix the call, and end this turn with one mounted activity " +
  "(a worked-example, quiz, or flashcard) — never leave the screen blank.";

// The in-frame card shown when a model CALL itself errored (auth/quota/network) — the failure the
// RECOVERY_NUDGE cannot fix, because there is no model to re-prompt. Mounting it clears the "thinking…"
// line (a mount ends the wait) and tells the learner what broke and the one command that diagnoses it,
// instead of an eternal spinner that hides a swallowed error. Plain markdown so it rides the same mount
// path as tutor prose; it is chrome, not learner content (no Item, never scheduled).
function modelErrorCard(message: string): string {
  return (
    "**⚠️ The tutor can't reach the model right now.**\n\n" +
    `\`${message}\`\n\n` +
    "The lesson can't continue until that's fixed. Run `tuitor doctor` to check your provider and " +
    "sign-in (for ChatGPT/Codex, `tuitor login`), then start again."
  );
}

// The pi adapter's per-wake mutable state, shared between the PiAgent's `turn` and the pi
// session's tool-call emit + transient sinks (which pi invokes from inside session.prompt / its
// hooks, where there is no nowMs to thread). `now` is the wake's shared timestamp, set at the top
// of each turn; `mounted` is the propose-failure recovery flag (audit P0-6), reset per wake and
// flipped true the instant a `mount` move returns ok. Both adapters keep one timestamp per wake
// (never per-move), so the journaled cadence is honest and replay is byte-stable (ADR-0011).
type PiWakeState = { now: number; mounted: boolean; lastError: string | undefined };

// The pi adapter as an AgentPort (ADR-0002, ADR-0017; doc 6 §6): the model loop sits behind the
// SAME seam the scripted adapter does, driven by the SAME shared wake loop (client.ts). Each
// `turn` is one wake: append the Digest to the append-only conversation (ADR-0011), assert the
// context still fits (loud before the model is prompted — pi swallows in-hook throws), prompt the
// model with the rendered Digest, recover once if the wake mounted nothing, then mount the tutor's
// prose as a markdown card. The model's tool calls reach the daemon through the session emit
// (wired to the connection in createPiAgent); the prose mount rides the wake loop's own `emit`.
// The clock is the wake's `nowMs`, passed in by the shared loop — every move and side-channel a
// wake emits shares it (ADR-0011 cadence). Respawn warm-resumes by construction (the pi session
// file under the data dir plus Registrar state carry the session). Deleting AgentPort breaks
// this loop, not just the scripted fixture — production runs the pi port through the shared path.
export class PiAgent implements AgentPort {
  // The last model error already surfaced as a card, so a crash-looping idle wake doesn't stack an
  // identical error card every wake (it re-mounts only when the error text changes).
  private lastSurfacedError: string | undefined;

  constructor(
    private readonly session: CreateAgentSessionResult["session"],
    private readonly conversation: ConversationEntry[],
    private readonly deps: PiSessionDeps,
    private readonly wake: PiWakeState,
    readonly disposeTrace: (() => void) | undefined,
    private readonly unsubscribe: (() => void) | undefined,
  ) {}

  async turn(digest: Digest, emit: EmitTurnMove, nowMs: number): Promise<void> {
    this.wake.now = nowMs;
    this.wake.mounted = false;
    this.wake.lastError = undefined;
    this.conversation.push({ kind: "digest", digest });
    ensureContextFits(this.deps, this.conversation);
    await this.session.prompt(renderDigest(digest));
    // Propose-failure recovery (audit P0-6): if the wake mounted nothing (a malformed/refused propose the
    // model never repaired, and no prose to mount below either), the turn would end on a blank screen. The
    // tool failure already reached the model as a tool result inside session.prompt(); here we re-prompt
    // ONCE with an explicit recovery nudge so it fixes the call and mounts. One retry only: if it still
    // mounts nothing, the wake ends (the next learner action wakes it again) rather than looping forever.
    // But NEVER nudge after a model-CALL error (this.wake.lastError — auth/quota/network): there is no
    // model to re-prompt, so a second call only repeats the failure and burns latency; surface it below.
    const tutorText = this.session.getLastAssistantText();
    if (!this.wake.lastError && !this.wake.mounted && !(tutorText && tutorText.length > 0)) {
      await this.session.prompt(RECOVERY_NUDGE);
    }
    const finalText = this.session.getLastAssistantText();
    accumulateTutorTurn(this.conversation, finalText);
    // Show the tutor's prose to the learner. The agent teaches by mounting widgets, but it also
    // talks (greetings, transitions, the explanation around a widget) — and that text has no other
    // path to the renderer (only mounts ride the canvas channel). So a turn that produced prose
    // mounts it as a markdown card in the transcript; a tool-only turn (pi returns undefined) mounts
    // nothing. Reuses the markdown prefab + the canvas-push channel via the wake loop's own emit.
    if (finalText && finalText.length > 0) {
      await emit(
        {
          kind: "dispatch",
          call: {
            method: "mount",
            params: {
              handle: `tutor:${nowMs}`,
              artifact: { kind: "prefab", name: "markdown", props: { text: finalText } },
              placement: "flow",
            },
          },
        },
        nowMs,
      );
    } else if (
      this.wake.lastError &&
      !this.wake.mounted &&
      this.wake.lastError !== this.lastSurfacedError
    ) {
      // The model call failed and nothing reached the screen. Surface it in-frame instead of leaving the
      // "thinking…" spinner running forever over a swallowed error (the regression the v0.5 first-run work
      // closed for an ABSENT provider but not for a present-but-failing one — e.g. a dead OAuth refresh).
      this.lastSurfacedError = this.wake.lastError;
      await emit(
        {
          kind: "dispatch",
          call: {
            method: "mount",
            params: {
              handle: `tutor-error:${nowMs}`,
              artifact: {
                kind: "prefab",
                name: "markdown",
                props: { text: modelErrorCard(this.wake.lastError) },
              },
              placement: "flow",
            },
          },
        },
        nowMs,
      );
    }
  }

  dispose(): void {
    this.unsubscribe?.();
    this.disposeTrace?.();
    this.session.dispose();
  }
}

// Build the pi port (ADR-0002, ADR-0017): wire the connection emitters through the shared per-wake
// state into PiSessionDeps, create the pi session, and hand back a PiAgent the shared wake loop
// drives. The session's tool-call emit flips `wake.mounted` on a successful mount (the one place
// every tutoring move flows through) and stamps each move + side channel with `wake.now` (set by
// `turn`), so the pi port keeps the per-wake clock cadence without owning its own counter. The
// profile snapshot is fetched ONCE by the caller before this (ADR-0011: frozen for the session).
export async function createPiAgent(deps: PiAgentDeps): Promise<PiAgent> {
  const conversation: ConversationEntry[] = [];
  const wake: PiWakeState = { now: 0, mounted: false, lastError: undefined };
  const { emitters } = deps;
  const sessionDeps: PiSessionDeps = {
    config: deps.config,
    dataDir: deps.dataDir,
    modelRuntime: deps.modelRuntime,
    frozen: buildFrozenContext(deps.profileSnapshot, deps.config.provider),
    conversation,
    traceNow: deps.traceNow,
    traceTimer: deps.traceTimer,
    emit: async (move) => {
      const response = await emitters.move(move.call, wake.now);
      if (move.call.method === "mount" && response.result.outcome === "ok") wake.mounted = true;
      // Record this move + outcome into the append-only conversation (bug H1): every tutoring tool
      // call flows through here, so this is the one place the agent's own moves become durable
      // context the NEXT wake reads — it stops re-bootstrapping because it sees "placeTrack → ok",
      // "proposeSyllabus → ok", "here is the plan", instead of a blank slate. A COMPACT entry on the
      // append region, never the frozen prefix (ADR-0011): the cached prefix stays byte-identical.
      conversation.push({ kind: "tool", entry: toolHistoryOf(move.call, response) });
      return response;
    },
    ...(emitters.usage ? { onUsage: (usage) => emitters.usage?.(usage, wake.now) } : {}),
    ...(emitters.trace ? { emitTrace: (text) => emitters.trace?.(text, wake.now) } : {}),
    ...(emitters.text ? { emitText: (text) => emitters.text?.(text, wake.now) } : {}),
    ...(emitters.toolActivity
      ? { emitToolActivity: (op) => emitters.toolActivity?.(op, wake.now) }
      : {}),
  };
  const { session, disposeTrace } = await createPiSession(sessionDeps);
  // Observe terminal model-call errors so a wake can surface them in-frame (modelErrorCard) instead of
  // an eternal "thinking…". pi handles a failed call internally — the turn ends with an assistant message
  // whose stopReason is "error", it never throws out of prompt() — so we read it off the event stream.
  // `willRetry` true means pi is auto-retrying a transient error (rate limit/overload); only a terminal,
  // non-retrying error is recorded. Reset per wake in turn(); the unsubscribe is disposed with the agent.
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== "agent_end" || event.willRetry) return;
    for (let i = event.messages.length - 1; i >= 0; i--) {
      const msg = event.messages[i] as {
        role?: string;
        stopReason?: string;
        errorMessage?: string;
      };
      if (msg.role !== "assistant") continue;
      wake.lastError =
        msg.stopReason === "error" ? (msg.errorMessage ?? "the model call failed") : undefined;
      break;
    }
  });
  return new PiAgent(session, conversation, sessionDeps, wake, disposeTrace, unsubscribe);
}

// The loud budget guard with the compact() fold (ADR-0011; pi swallows in-hook throws, see
// assertContextFits). assertContextFits throws ContextBudgetError naming compact(); on the first
// such throw we fold the conversation (rewind-and-summarize) and retry the check ONCE. If the
// folded context STILL overflows, the loud failure stands — the fold could not help, and ADR-0011
// forbids silently truncating. The fold is spliced into the SAME conversation array the pi context
// hook closes over (a reassign would leave the hook pointing at the pre-fold array), so the next
// assemble() — both the guard's and pi's hook — sees the folded layout, prefix still byte-identical.
export function ensureContextFits(deps: PiSessionDeps, conversation: ConversationEntry[]): void {
  try {
    assertContextFits(deps);
  } catch (e) {
    if (!(e instanceof ContextBudgetError)) throw e;
    conversation.splice(0, conversation.length, ...compact(conversation));
    assertContextFits(deps);
  }
}

// The salient-argument fingerprint of a tutoring move (bug H1): the ONE id that distinguishes a
// repeat call from a fresh one, so the agent reads "placeTrack (Rust)" / "upsertConcept (closures)"
// and stops re-issuing the same move. Pulled mechanically from the well-known key per method —
// compact by design (never the whole params blob, which would balloon the append region and bust
// the cache budget). Undefined when nothing salient is present, so the rendered line stays terse.
function argsDigestOf(call: DispatchMove["call"]): string | undefined {
  const p = call.params as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  // The Syllabus/curriculum moves are about a list of Concepts; surface its size + head so a
  // re-propose reads differently from the first propose (the H1 churn was 7 re-proposes a turn).
  const concepts = p.concepts ?? p.approved;
  if (Array.isArray(concepts)) {
    const head = concepts.filter((c): c is string => typeof c === "string");
    return `${head.length} concepts${head.length > 0 ? `: ${head.slice(0, 3).join(", ")}` : ""}`;
  }
  return (
    str(p.subject) ??
    str(p.id) ??
    str(p.concept) ??
    str(p.label) ??
    str(p.item) ??
    str(p.handle) ??
    str(p.track) ??
    (typeof p.proposal === "object" && p.proposal !== null
      ? str((p.proposal as { id?: unknown }).id)
      : undefined)
  );
}

// Derive the COMPACT tool-history entry the assembler appends to the conversation (bug H1). The
// summary is mechanical and deterministic (no model, no clock): an ok carries the move's salient id
// (or "done"), a refusal carries the refusal REASON verbatim (that is exactly what tells the agent
// to do something else — mint the misconception, upsert the missing Concept — instead of retrying
// blind), and an error carries the error message. Never the full result blob: a compact record the
// agent reconstructs its position from, the way it reconstructs mastery from snapshot + deltas.
export function toolHistoryOf(
  call: DispatchMove["call"],
  response: DispatchResponse,
): ToolHistoryEntry {
  const argsDigest = argsDigestOf(call);
  const base = {
    version: TOOL_HISTORY_VERSION as typeof TOOL_HISTORY_VERSION,
    method: call.method,
  };
  const r = response.result;
  if (r.outcome === "refusal") {
    return {
      ...base,
      outcome: "refusal",
      summary: r.refusal.reason,
      ...(argsDigest ? { argsDigest } : {}),
    };
  }
  if (r.outcome === "error") {
    return {
      ...base,
      outcome: "error",
      summary: r.error.message,
      ...(argsDigest ? { argsDigest } : {}),
    };
  }
  return {
    ...base,
    outcome: "ok",
    // The argsDigest IS the ok line's meaningful summary (the Subject, the Concept id, "4 concepts:
    // …"). Carrying it in BOTH `summary` and `argsDigest` rendered it TWICE — `→ ok: Rust (Rust)` —
    // the exact context bloat H1 set out to cut. Keep it in the summary and drop the duplicate
    // argsDigest field so the fingerprint appears once (renderToolHistory appends argsDigest in parens
    // only when present). (Refusal/error branches differ: their summary is the reason/message —
    // distinct from the fingerprint — so they keep argsDigest to stay distinguishable.)
    summary: argsDigest ?? "done",
  };
}

// Append the tutor's assistant turn to the append-only conversation so the fold and the next
// turn's context carry the real back-and-forth (without this the conversation held only Digests,
// never what the tutor said). An empty turn, or a tool-only turn with no prose (pi returns
// undefined), appends nothing.
export function accumulateTutorTurn(
  conversation: ConversationEntry[],
  tutorText: string | undefined,
): void {
  if (tutorText && tutorText.length > 0) conversation.push({ kind: "tutor", text: tutorText });
}

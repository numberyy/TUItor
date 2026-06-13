import {
  AuthStorage,
  type ContextEvent,
  type CreateAgentSessionResult,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  getAgentDir,
  ModelRegistry,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { DispatchResponse } from "@tuitor/schemas";
import { codexAuthStorage } from "./codex-auth";
import type { ProviderModelConfig } from "./config";
import {
  type AssembledMessage,
  assemble,
  type ConversationEntry,
  type FrozenContext,
} from "./context";
import type { DispatchMove } from "./port";
import { PEDAGOGY_PROMPT } from "./prompt";
import { callTool, TUTORING_TOOLS, type TutoringTool } from "./tools";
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

// Build the full tutoring tool set as pi ToolDefinitions. This is the only set the model sees;
// pi's read/bash/edit/write are disabled at session creation.
export function buildTutoringToolDefs(emit: EmitMove): ToolDefinition[] {
  return TUTORING_TOOLS.map((t) => toPiTool(t, emit));
}

// A measured per-turn usage report (v0.2 cost meter; prerequisites "cost meter"). pi exposes the
// provider's REAL usage on each assistant turn (input/output token counts and a computed cost), so
// this carries measured numbers, not estimates — there is no honesty gap. costUsd is omitted when
// the turn reports no cost (an adapter/model pi could not price), so the meter shows tokens only
// rather than a fabricated $0.
export type TurnUsage = { inputTokens: number; outputTokens: number; costUsd?: number };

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
      });
    });
  };
}

// pi's measured usage shape (a subset of pi-ai's Usage — the fields the meter reads). Kept local so
// pi-ai stays out of this module's type surface, the same posture the model cast takes below.
type PiUsage = { input: number; output: number; cost?: { total: number } };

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
  // A model to use directly instead of resolving config.provider/model through the registry.
  // Production omits it (the one model is env-config'd, ADR-0011); the zero-token test injects
  // pi's faux model here so the whole adapter — tools, context hook, session files — runs with
  // no API call. `unknown` keeps pi-ai out of this module's type surface; pi validates the model.
  model?: unknown;
  // The cost-meter sink (v0.2): called with each assistant turn's measured usage. The wake loop
  // forwards it to the daemon's reportUsage route. Omitted by tests that don't exercise the meter.
  onUsage?: (usage: TurnUsage) => void;
};

// The frozen context the assembler and pi both build from. The profile snapshot is captured once
// at session start (ADR-0011); the tools are advertised to the assembler's prefix as name +
// description + typebox schema, so the prefix reflects exactly what the model can call.
export function buildFrozenContext(profileSnapshot: string): FrozenContext {
  return {
    systemPrompt: PEDAGOGY_PROMPT,
    profileSnapshot,
    tools: TUTORING_TOOLS.map((t) => ({
      name: t.method,
      description: t.description,
      parameters: zodToTypebox(t.params),
    })),
  };
}

// Create the pi-backed AgentSession with our tutoring tools and model. pi's coding tools are
// disabled (noTools:"all"); the model comes from env config (one model, ADR-0011); the session
// JSONL lives under our data dir so a respawned agent warm-resumes from it. The API key is passed
// in-memory via the provider call config and never written by us.
export async function createPiSession(deps: PiSessionDeps): Promise<CreateAgentSessionResult> {
  // Two auth seams, branched on the config's discriminant (config.ts). An `apiKey` provider
  // (anthropic) rides an in-memory runtime override — never written to auth.json (local-first; the
  // key leaves the machine only as the provider call). An `oauth` provider (openai-codex) reads its
  // token from the persistent auth.json that `tuitor login` wrote: pi's AuthStorage holds the OAuth
  // credential and refreshes it in place on expiry, so no secret is held by us at all. The faux test
  // path (deps.model injected) never reaches a provider call, so either storage works there.
  const authStorage =
    deps.config.auth === "oauth" ? codexAuthStorage(deps.dataDir) : AuthStorage.inMemory();
  if (deps.config.auth === "apiKey") {
    authStorage.setRuntimeApiKey(deps.config.provider, deps.config.apiKey);
  }
  const modelRegistry = ModelRegistry.create(authStorage);
  const model = deps.model ?? modelRegistry.find(deps.config.provider, deps.config.model);
  if (!model) {
    throw new Error(
      `model not found: ${deps.config.provider}/${deps.config.model}. ` +
        `Check TUITOR_AGENT_PROVIDER / TUITOR_AGENT_MODEL against the built-in model list.`,
    );
  }
  // The resource loader carries our two layout inputs into pi: the pedagogy prompt as pi's
  // system prompt (the frozen-prefix head — the rules live in the Registrar, not here), and the
  // ContextAssembler bound as the `context` hook (extensionFactories) so every LLM call uses our
  // exact cache-safe layout (doc 6 §6, ADR-0011). Disk discovery is off (noExtensions et al.) so
  // a tutoring session loads no arbitrary project extension, skill, or context file — only our
  // wiring. The conversation array is the assembler's append-only store; the adapter's caller
  // appends learner/tutor turns and Digests to it.
  const resourceLoader = new DefaultResourceLoader({
    cwd: deps.dataDir,
    agentDir: getAgentDir(),
    systemPrompt: deps.frozen.systemPrompt,
    extensionFactories: [
      tutorContextExtension(deps.frozen, deps.conversation, deps.config.contextBudget),
      // The cost-meter observer (v0.2), registered only when a sink is wired. A separate factory
      // from the context hook so the cache-safe prefix is untouched (ADR-0011).
      ...(deps.onUsage ? [usageReportExtension(deps.onUsage)] : []),
    ],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const sessionDir = `${deps.dataDir}/pi-sessions`;
  return createAgentSession({
    // pi owns Model<any>; keeping pi-ai out of our type surface means casting here at the one
    // seam that talks to pi. The model is either pi's faux model (tests) or a ModelRegistry
    // result (production) — both are pi Models, validated by createAgentSession.
    model: model as NonNullable<Parameters<typeof createAgentSession>[0]>["model"],
    // Disable pi's built-in coding tools and exclude them outright, so the model sees ONLY our
    // tutoring tools (ADR-0002: "pi's coding tools not registered"). `noTools:"builtin"` keeps
    // customTools active while suppressing read/bash/edit/write; excludeTools drops them from the
    // registry entirely, including the extras (grep/find/ls), so none can ever be advertised.
    noTools: "builtin",
    excludeTools: PI_CODING_TOOLS,
    customTools: buildTutoringToolDefs(deps.emit),
    // Reasoning effort (the Codex tutor defaults to "low" for fast turns, config.ts; raise via
    // TUITOR_AGENT_REASONING_EFFORT). pi clamps it to the model's supported thinking levels and maps
    // it to the provider's reasoning-effort param; omitted →
    // pi uses the model's own default. The faux test model ignores it.
    ...(deps.config.reasoningEffort ? { thinkingLevel: deps.config.reasoningEffort } : {}),
    authStorage,
    modelRegistry,
    resourceLoader,
    sessionManager: SessionManager.create(deps.dataDir, sessionDir),
  });
}

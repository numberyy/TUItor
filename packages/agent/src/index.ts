export {
  type AgentConn,
  applyMoves,
  connectAgent,
  disconnectAgent,
  emitMove,
  nextDigest,
  runWakeLoop,
} from "./client";
export {
  DEFAULT_CONTEXT_BUDGET,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  type ProviderModelConfig,
  readProviderConfig,
} from "./config";
export {
  type AssembledMessage,
  type AssembledRole,
  type AssembleResult,
  assemble,
  ContextBudgetError,
  type ConversationEntry,
  compact,
  estimateTokens,
  type FrozenContext,
  type FrozenTool,
  renderDigest,
} from "./context";
export { loadScript, readConfig, runAgent } from "./main";
export {
  assertContextFits,
  buildFrozenContext,
  buildTutoringToolDefs,
  createPiSession,
  type EmitMove,
  type PiSessionDeps,
  tutorContextExtension,
} from "./pi";
export type {
  AgentMove,
  AgentPort,
  BranchMove,
  DispatchCall,
  DispatchMove,
  RewindMove,
} from "./port";
export { PEDAGOGY_PROMPT } from "./prompt";
export {
  type DigestPattern,
  type Script,
  ScriptError,
  ScriptedAgent,
  type ScriptStep,
} from "./scripted";
export {
  type AgentSpawnConfig,
  type AgentSupervisorHandle,
  type BackoffPolicy,
  DEFAULT_BACKOFF,
  superviseAgent,
} from "./supervisor";
export { callTool, TUTORING_TOOLS, type TutoringTool } from "./tools";
export { SchemaConversionError, zodToTypebox } from "./typebox";

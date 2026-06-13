import type { Digest } from "@tuitor/schemas";

// The ContextAssembler (CONTEXT: ContextAssembler; doc 6 §6, ADR-0011). Session state in → the
// exact message array out. It owns every cache-discipline invariant: Anthropic prompt caching
// only works on an unchanged prefix, so this module lays the context out so the prefix is
// byte-identical across turns and never edited in place. The pi `context` hook is a one-line
// adapter over `assemble()` (doc 6 §6); the assembler itself is pi-free so the cache invariants
// are unit-testable without a model, a process, or a token.
//
// The load-bearing order (doc 6 §6):
//   1. Global frozen prefix: system prompt (the pedagogy draft, ≤2k tokens — the rules live in
//      the Registrar's protocol, not here) + tool definitions. Frozen for the session.
//   2. Session-stable region: the learner-profile snapshot, frozen at session start. Mastery
//      changes do NOT edit it (that would bust the cache); they arrive as appended Digest
//      entries and the model reconstructs snapshot + deltas (ADR-0011).
//   3. Append-only conversation.
//   4. Digest injections, appended on the cache-safe path — never edits earlier in place.

// One assembled message: the minimal role+text shape the pi adapter maps to pi's UserMessage /
// AssistantMessage at the seam. `system` is our own role for the frozen prefix and Digest
// injections; the adapter renders it on the provider's cache-safe injection path (a leading
// system block for the prefix; a mid-conversation system block where the provider supports it,
// with a text-block fallback — see the pi adapter).
export type AssembledRole = "system" | "user" | "assistant";
export type AssembledMessage = { role: AssembledRole; text: string };

// A tool definition as the frozen prefix sees it: name + description + a stable JSON schema of
// its parameters. The assembler serializes these deterministically so the prefix never shifts
// because a tool's schema was enumerated in a different order.
export type FrozenTool = { name: string; description: string; parameters: unknown };

// The session-stable inputs that form the cached prefix + snapshot. Captured once at session
// start and never mutated; re-assembling with the same FrozenContext yields a byte-identical
// prefix every turn.
export type FrozenContext = {
  systemPrompt: string;
  tools: FrozenTool[];
  // The learner-profile snapshot, frozen at session start (doc 6 §6 decision 1). Plain text —
  // the agent reconstructs the current picture as snapshot + appended Digest deltas.
  profileSnapshot: string;
};

// A turn the assembler has already absorbed into the append-only conversation. Digests render
// as `system` injections (the cache-safe path); learner and tutor text render as user/assistant.
export type ConversationEntry =
  | { kind: "digest"; digest: Digest }
  | { kind: "learner"; text: string }
  | { kind: "tutor"; text: string };

// A loud token-budget failure (doc 6 §6 decision 2): the assembler tracks an explicit budget
// and fails *loud* rather than silently truncating. The message names compact() — the v0.2
// folding seam (a stub here) — so the failure points at the intended remedy, not at a silent
// degradation the cache-discipline invariant forbids.
export class ContextBudgetError extends Error {
  constructor(
    readonly used: number,
    readonly budget: number,
  ) {
    super(
      `context budget exceeded: ${used} tokens used, budget ${budget}. ` +
        `v0.1 never silently truncates (ADR-0011); compact() is the v0.2 folding seam — ` +
        `until it lands, shorten the session or raise the budget deliberately.`,
    );
    this.name = "ContextBudgetError";
  }
}

// compact() — the extension point doc 6 §6 names. v0.1 has no folding mechanics (segment
// summary + Episode anchors land in v0.2, when real lesson lengths are known); the seam exists
// so ContextBudgetError can name it and so the v0.2 work turns a key instead of retrofitting.
// Calling it in v0.1 is a deliberate, loud "not yet", never a silent no-op fold.
export function compact(_entries: ConversationEntry[]): never {
  throw new Error("compact() is a v0.1 stub seam (doc 6 §6); context folding lands in v0.2");
}

// The deterministic token estimate. Replay correctness and the byte-identical-prefix test both
// require that "how many tokens is this" is a pure function of the text, with no model call and
// no ambient state. A coarse chars-per-token heuristic is enough for the budget guard (the real
// per-model accounting is a v0.2 concern alongside compact()); what matters in v0.1 is that it
// is deterministic and monotonic, so a session exactly at the limit and one token over are
// distinguishable in a test without a network call.
const CHARS_PER_TOKEN = 4;
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

// Render the frozen prefix (system prompt + tool definitions) as messages. Deterministic
// serialization is the whole game: tools are emitted in array order, each as a single system
// line with its parameters JSON-stringified with sorted keys, so the prefix text is a pure
// function of FrozenContext and never shifts under map/object enumeration order.
function freezePrefix(frozen: FrozenContext): AssembledMessage[] {
  const toolLines = frozen.tools.map(
    (t) => `- ${t.name}: ${t.description}\n  params: ${stableStringify(t.parameters)}`,
  );
  const prefixText = `${frozen.systemPrompt}\n\n## Tools\n${toolLines.join("\n")}`;
  return [{ role: "system", text: prefixText }];
}

// The session-stable snapshot block. Appended after the frozen prefix, before any conversation;
// frozen at session start, never edited (ADR-0011).
function snapshotBlock(frozen: FrozenContext): AssembledMessage[] {
  return [{ role: "user", text: `## Learner profile (snapshot)\n${frozen.profileSnapshot}` }];
}

// Render a Digest as a cache-safe system injection (doc 6 §4, §6): the wake bundle plus any
// mastery deltas as append-only lines ("closures 0.4→0.6"). Deterministic text so a Digest
// injected between two turns leaves the prefix byte-identical and the injection itself stable.
export function renderDigest(digest: Digest): string {
  const lines = [`## Digest (woke: ${digest.reason})`, ...digest.summaries];
  for (const d of digest.masteryDeltas) {
    lines.push(`${d.concept} ${d.from}→${d.to}`);
  }
  if (digest.idleMs !== undefined) lines.push(`idle ${digest.idleMs}ms`);
  return lines.join("\n");
}

function renderEntry(entry: ConversationEntry): AssembledMessage {
  if (entry.kind === "digest") return { role: "system", text: renderDigest(entry.digest) };
  if (entry.kind === "learner") return { role: "user", text: entry.text };
  return { role: "assistant", text: entry.text };
}

// The whole module's job: state in → exact message array out, with the cache layout fixed and
// the budget enforced loudly. `budgetTokens` is the explicit ceiling; assembling a context that
// would exceed it throws ContextBudgetError (which names compact()), never a silent truncation.
//
// The returned `prefix` is exactly the messages that must stay byte-identical across turns: the
// frozen prefix plus the session-stable snapshot. The byte-identical-prefix test (ADR-0011)
// asserts equality of `prefix` across consecutive turns and across a Digest injection.
export type AssembleResult = {
  prefix: AssembledMessage[];
  messages: AssembledMessage[];
  usedTokens: number;
};

export function assemble(
  frozen: FrozenContext,
  conversation: ConversationEntry[],
  budgetTokens: number,
): AssembleResult {
  const prefix = [...freezePrefix(frozen), ...snapshotBlock(frozen)];
  const messages = [...prefix, ...conversation.map(renderEntry)];
  const usedTokens = messages.reduce((n, m) => n + estimateTokens(m.text), 0);
  if (usedTokens > budgetTokens) throw new ContextBudgetError(usedTokens, budgetTokens);
  return { prefix, messages, usedTokens };
}

// Deterministic JSON: object keys sorted recursively, so a tool's parameter schema serializes
// to the same string regardless of property insertion order. Without this the frozen prefix
// could differ byte-for-byte between two runs that built the same schema differently, silently
// busting the cache — exactly the failure ADR-0011 exists to prevent.
function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

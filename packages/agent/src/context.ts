import type { Digest, ToolHistoryEntry } from "@tuitor/schemas";

// The ContextAssembler (CONTEXT: ContextAssembler; doc 6 §6, ADR-0011). Session state in → the
// exact message array out. It owns every cache-discipline invariant: Anthropic prompt caching
// only works on an unchanged prefix, so this module lays the context out so the prefix is
// byte-identical across turns and never edited in place. The pi `context` hook is a one-line
// adapter over `assemble()` (doc 6 §6); the assembler itself is pi-free so the cache invariants
// are unit-testable without a model, a process, or a token.
//
// The load-bearing order (doc 6 §6):
//   1. Global frozen prefix: system prompt (the pedagogy draft — the rules live in the Registrar's
//      protocol, not here) + tool definitions. Frozen for the session.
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
// A `tool` entry is the agent's OWN prior move + outcome (bug H1): the assembled context carried
// only digest/learner/tutor, so on each wake the agent never saw the tool calls it already made
// and re-bootstrapped from zero (placeTrack×3, upsertConcept×26, proposeSyllabus×7 over three
// turns). Carrying a COMPACT ToolHistoryEntry per call — method + outcome + short summary, never
// the full params/result blob — lets the agent reconstruct "I already placed this Track / ratified
// this Syllabus / am here in the plan" the same way it reconstructs mastery from snapshot + Digest
// deltas. It renders as a `system` injection on the append-only path, so the frozen prefix stays
// byte-identical (ADR-0011) — the entry rides the append region, never the cached prefix.
export type ConversationEntry =
  | { kind: "digest"; digest: Digest }
  | { kind: "learner"; text: string }
  | { kind: "tutor"; text: string }
  | { kind: "tool"; entry: ToolHistoryEntry };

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

// How many trailing conversation entries compact() keeps verbatim. Conservative by design (the
// roadmap's tuning lever once real lesson lengths exist): the recent turns are where the model
// most needs full fidelity, so the fold only collapses the older head. A constant, not config —
// thresholds harden when v0.2 lesson-length data arrives.
export const COMPACT_KEEP_TAIL = 8;

// A folded conversation entry: one summary block standing in for a run of older entries. It is a
// `tutor`-role text entry so it renders on the assistant path (the model reads it as "here is what
// happened earlier"). The summary text is assembled MECHANICALLY from the folded entries — zero
// tokens, fully deterministic (same input → byte-identical fold); a model-written summary is a
// later upgrade, not v0.1 of this seam. The anchors (Concept / Item ids the folded digests
// referenced) are preserved verbatim so the agent can still anchor reviews to the moments they
// came from (Episode moment anchors, CONTEXT: every Item links back to its Episode moment).
function foldSummary(folded: ConversationEntry[]): string {
  const lines: string[] = ["## Earlier (folded)"];
  // Anchors: every Concept and Item id the folded digests named, in first-seen order, de-duped.
  // These are the moment references the agent must still be able to point at after the fold, so
  // they survive verbatim — the fold is rewind-and-summarize, never rewind-and-forget (ADR-0011).
  const concepts: string[] = [];
  const items: string[] = [];
  const note = (list: string[], id: string): void => {
    if (!list.includes(id)) list.push(id);
  };
  for (const entry of folded) {
    if (entry.kind === "digest") {
      const d = entry.digest;
      for (const s of d.summaries) lines.push(`- ${s}`);
      for (const m of d.masteryDeltas) {
        note(concepts, m.concept);
        lines.push(`- ${m.concept} ${m.from}→${m.to}`);
      }
      const st = d.struggle;
      if (st) {
        if (st.recentBurst) note(items, st.recentBurst.item);
        for (const w of st.wrongStreaks ?? []) note(items, w.item);
        for (const h of st.hintDepth ?? []) note(items, h.item);
      }
    } else if (entry.kind === "learner") {
      lines.push(`- learner: ${entry.text}`);
    } else if (entry.kind === "tool") {
      // A folded tool move keeps its method + outcome verbatim, so the agent still reads "I already
      // did this" after the head is summarized — rewind-and-summarize, never rewind-and-forget (H1).
      const e = entry.entry;
      lines.push(`- tool ${e.method} → ${e.outcome}: ${e.summary}`);
    } else {
      lines.push(`- tutor: ${entry.text}`);
    }
  }
  if (concepts.length > 0) lines.push(`anchors (concepts): ${concepts.join(", ")}`);
  if (items.length > 0) lines.push(`anchors (items): ${items.join(", ")}`);
  return lines.join("\n");
}

// compact() — the rewind-and-summarize fold (doc 6 §6, ADR-0011; the extension point the v0.1
// stub named). Mechanics: the trailing COMPACT_KEEP_TAIL entries survive verbatim; everything
// older folds into ONE summary block (a `tutor` entry carrying the mechanical digest of the head,
// with Concept/Item anchors preserved verbatim). The frozen prefix + profile snapshot live in
// FrozenContext and are NOT touched here — they stay byte-identical across the fold (the
// byte-identical-prefix test holds post-fold). Deterministic and zero-token: same entries in →
// byte-identical entries out. A conversation already at/under the keep-tail has nothing to fold
// and is returned unchanged (the caller then surfaces the loud ContextBudgetError — the fold
// could not help).
export function compact(entries: ConversationEntry[]): ConversationEntry[] {
  if (entries.length <= COMPACT_KEEP_TAIL) return entries;
  const head = entries.slice(0, entries.length - COMPACT_KEEP_TAIL);
  const tail = entries.slice(entries.length - COMPACT_KEEP_TAIL);
  return [{ kind: "tutor", text: foldSummary(head) }, ...tail];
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
  const lines = [`## Digest (woke: ${digest.reason})`];
  // The session posture (G1), rendered append-only on the OPENING Digest that carries it (the daemon
  // stamps `ask`→answer, `learn`→teach). Omitted when absent so a Digest without posture renders
  // byte-identically to the pre-G1 text (ADR-0011). The prompt's answer-vs-teach guidance leans on it.
  if (digest.posture !== undefined) lines.push(`posture: ${digest.posture}`);
  lines.push(...digest.summaries);
  for (const d of digest.masteryDeltas) {
    lines.push(`${d.concept} ${d.from}→${d.to}`);
  }
  if (digest.idleMs !== undefined) lines.push(`idle ${digest.idleMs}ms`);
  // The composed struggle picture (v0.2), rendered append-only after the existing lines so a
  // Digest WITHOUT struggle produces byte-identical text to v0.1 (the byte-identical-prefix test
  // stays green; ADR-0011). Each measure renders on its own deterministic line, omitted when
  // absent — struggle is curriculum context the agent reads, never an FSRS grade (doc 8).
  const s = digest.struggle;
  if (s) {
    lines.push("### Struggle");
    if (s.idleMs !== undefined) lines.push(`idle ${s.idleMs}ms`);
    if (s.pauseProfile) {
      lines.push(`pauses ${s.pauseProfile.gaps} (longest ${s.pauseProfile.longestGapMs}ms)`);
    }
    if (s.recentBurst) {
      lines.push(`burst ${s.recentBurst.item}: ${s.recentBurst.wrongResubmits} wrong resubmits`);
    }
    for (const w of s.wrongStreaks ?? []) lines.push(`wrong-streak ${w.item}: ${w.streak}`);
    for (const h of s.hintDepth ?? []) lines.push(`hint-depth ${h.item}: ${h.maxLevel}`);
    if (s.immediateRevealRate !== undefined) {
      lines.push(`immediate-reveal rate ${s.immediateRevealRate}`);
    }
  }
  return lines.join("\n");
}

// Render one recorded tool call as a cache-safe `system` injection (bug H1): a single compact line
// the agent reads to know what it already did, e.g. `placeTrack → ok: under Subject "Rust"`. The
// optional argsDigest is appended in parens so repeat calls are distinguishable without the full
// params blob. Deterministic text (no clock, no ambient state) so the appended entry is byte-stable
// and the frozen prefix never shifts (ADR-0011).
export function renderToolHistory(entry: ToolHistoryEntry): string {
  const args = entry.argsDigest ? ` (${entry.argsDigest})` : "";
  return `## Tool ${entry.method} → ${entry.outcome}: ${entry.summary}${args}`;
}

function renderEntry(entry: ConversationEntry): AssembledMessage {
  if (entry.kind === "digest") return { role: "system", text: renderDigest(entry.digest) };
  if (entry.kind === "learner") return { role: "user", text: entry.text };
  if (entry.kind === "tool") return { role: "system", text: renderToolHistory(entry.entry) };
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

import { z } from "zod";

// Tool-history context entry (adaptive-canvas scope §2 bug H1). The HIGHEST-leverage fix: today the
// agent's assembled context (ConversationEntry = digest|learner|tutor) carries NO record of the tool
// calls the agent itself made, so it cannot see its own prior moves and re-bootstraps every turn
// (placeTrack×3, upsertConcept×26, proposeSyllabus×7). This is the compact, deterministic record of a
// tool call + its outcome that the SYSTEM track folds into the assembled context as a new
// ConversationEntry variant (kind:"tool", carrying a ToolHistoryEntry). It is DATA the assembler
// renders — schema-first so the agent package and the daemon cannot drift on the shape.
//
// Cache discipline (ADR-0011): these append to the context like Digests — never edited in place — so
// the frozen prefix stays byte-identical. The record is COMPACT by design: the outcome tag + a short
// summary string, not the full params/result blob (that would balloon the window and bust the cache
// budget). The agent reconstructs "I already placed this Track / proposed this Syllabus" from the
// method name + summary, the same way it reconstructs mastery from snapshot + Digest deltas.

export const TOOL_HISTORY_VERSION = 1;

// The outcome of a recorded tool call, mirroring the Dispatch response's three outcomes
// (ok/refusal/error) exactly — so the agent reads its own history in the same vocabulary the live
// responses use, never a fourth fictional state. An unknown outcome fails parse (additive/closed).
export const ToolOutcome = z.enum(["ok", "refusal", "error"]);
export type ToolOutcome = z.infer<typeof ToolOutcome>;

// One recorded tool call the agent made this session: the method, its outcome, and a SHORT
// human-readable summary the assembler renders (e.g. `placeTrack → ok: under Subject "Rust"`,
// `proposeSyllabus → refusal: minted misconception needed`). `summary` is mechanically derived by
// the SYSTEM track from the call + result (no model) — compact, deterministic, cache-safe. `argsDigest`
// is an OPTIONAL tiny fingerprint of the salient arguments (e.g. the Concept ids, the Subject label) so
// the agent can tell repeat calls apart without the full params blob; absent when there is nothing
// salient to fingerprint.
export const ToolHistoryEntry = z
  .object({
    version: z.literal(TOOL_HISTORY_VERSION),
    method: z.string(),
    outcome: ToolOutcome,
    summary: z.string(),
    argsDigest: z.string().optional(),
  })
  .strict();
export type ToolHistoryEntry = z.infer<typeof ToolHistoryEntry>;

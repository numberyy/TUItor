import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type Deprecated,
  type DispatchResponse,
  type HintLadder,
  type Item,
  Item as ItemSchema,
  PROTOCOL_VERSION,
  type Signal,
  type StabilityTier,
} from "@tuitor/schemas";
import { z } from "zod";
import { type Conn, call, connectOrSpawn, disconnect } from "./client";

// The learner-model MCP server (v0.2; roadmap 02 D-8, prerequisites "MCP-lite transport"). The first
// PUBLIC protocol surface: a stdio MCP server exposing four v1 tools — get_due_reviews,
// get_learner_profile, record_outcome, create_review_item — each a thin 1:1 proxy over the daemon
// socket as the `mcp` caller, plus the surface-v2 EXPERIMENTAL create_lesson_handoff (the flagship
// "teach me what you just did" handoff, plans/04 §7). The v1 four are STABLE as of v1.0 (the surface
// freeze, roadmap 06): the tool names, their input shapes, and their output JSON are frozen under the
// additive-evolution guarantee (docs/STABILITY.md) — new tools/fields APPEND, nothing is repurposed,
// and removal of any frozen surface requires a published deprecation cycle. Nobody bypasses the
// Registrar: a write is an ordinary attempt Signal through the `record` route, and the tool boundary
// refuses anything an external agent must not submit (a judged GradeReport). Zero-token by
// construction — it never wakes the tutor or the judge, it only reads and records.
//
// Auth/transport: stdio (the host MCP client spawns `tuitor mcp` and speaks JSON-RPC over its
// stdin/stdout). The daemon is auto-spawned like every other CLI path (connectOrSpawn). The MCP
// server is an ordinary unprivileged Dispatch client; the socket's filesystem-permission boundary is
// the real boundary, the same one the renderer and agent cross.

// The MCP surface version (the versioned changelog contract, docs/STABILITY.md). This is the
// learner-model MCP surface's OWN version, separate from the CLI package version and the wire
// PROTOCOL_VERSION: it bumps when a tool is added, a field is added, or a deprecation cycle
// completes — never silently, and every bump lands in CHANGELOG.md under the MCP heading. v1 is the
// frozen surface graduated at TUItor v1.0; v2 appends the experimental create_lesson_handoff (the
// changelog's "### MCP surface v2" entry).
export const MCP_SURFACE_VERSION = 2;

// One tool's stability declaration on the frozen surface (roadmap 06 surface freeze). `tier` is the
// stability tier the host client can trust (`stable` since v1.0); `since` is the surface version the
// tool was introduced (the changelog contract); `deprecated`, when present, is the additive
// deprecation marker — a tool is NEVER removed silently, it is first marked here, surfaced in its
// description, and removed only after the stated cycle (docs/STABILITY.md). The marker is data, so a
// host client (and the changelog) reads the deprecation uniformly. A field-level deprecation works
// the same way: the marker lives in the field's description, additive to the input schema. A NEW tool
// starts `experimental` (STABILITY.md: a surface graduates experimental → stable only on usage
// evidence, never on ambition) — it may change or vanish without a deprecation cycle, and its
// description says so at the boundary.
type ToolStability = { tier: StabilityTier; since: number; deprecated?: Deprecated };

// Render a tool's stability declaration into a one-line prefix the host client sees on the
// description (the SDK ships descriptions verbatim to the client). A stable tool reads "STABLE (MCP
// surface vN)."; a deprecated tool reads "DEPRECATED (since X, removed after Y; use Z): reason" so an
// external agent migrates BEFORE the surface changes under it — the deprecation is visible at the
// tool boundary, not buried in a changelog. Additive: marking a tool deprecated changes only this
// prefix string, never the tool's input/output shape.
function stabilityPrefix(s: ToolStability): string {
  if (s.deprecated) {
    const use = s.deprecated.replacement ? `; use ${s.deprecated.replacement}` : "";
    const why = s.deprecated.reason ? `: ${s.deprecated.reason}` : ".";
    return `DEPRECATED (since ${s.deprecated.since}, removed after ${s.deprecated.removeAfter}${use})${why}`;
  }
  // An experimental tool warns at the boundary (STABILITY.md's experimental tier): the host client
  // should not build a frozen dependency on it — it may change without a deprecation cycle.
  if (s.tier === "experimental") {
    return `EXPERIMENTAL (MCP surface v${MCP_SURFACE_VERSION}; may change without a deprecation cycle).`;
  }
  return `${s.tier.toUpperCase()} (MCP surface v${MCP_SURFACE_VERSION}).`;
}

// The Dispatch seam the tool handlers run over — send a method + params, get a response. The socket
// client satisfies it in production; a recording stub satisfies it in tests, so the handlers are
// testable against a real daemon socket without ever constructing the MCP transport. `session`, when
// given, names the session this call runs AS (params injection + envelope context): the review tools
// omit it and ride the server run's shared review session, but create_lesson_handoff authors into its
// OWN per-handoff session on the handoff Track — and ratify reads its session from the envelope
// context, so without the override a bootstrapped review session would silently claim the handoff's
// ratifications. Additive and optional, so every existing 3-arg caller still satisfies the seam.
export interface McpCaller {
  send(
    method: string,
    params: Record<string, unknown>,
    nowMs: number,
    session?: string,
  ): Promise<DispatchResponse>;
}

// The frozen MCP surface: one ToolStability declaration per tool (the versioned changelog contract,
// docs/STABILITY.md). The four v1 tools are STABLE since surface v1 (the v1.0 freeze). To deprecate a
// tool additively, set its `deprecated` marker here — `stabilityPrefix` then surfaces it at the tool
// boundary, and the tool keeps working through the stated removal cycle. A NEW tool appends a row
// with `since: 2` (and bumps MCP_SURFACE_VERSION) — never repurposing an existing one; it starts
// `experimental` per STABILITY.md and graduates only on usage evidence (create_lesson_handoff is
// exactly such an append). Exported so the surface contract is testable (the graduated-surface +
// deprecation-round-trip tests read it).
export const MCP_SURFACE: Record<
  | "get_due_reviews"
  | "get_learner_profile"
  | "record_outcome"
  | "create_review_item"
  | "create_lesson_handoff",
  ToolStability
> = {
  get_due_reviews: { tier: "stable", since: 1 },
  get_learner_profile: { tier: "stable", since: 1 },
  record_outcome: { tier: "stable", since: 1 },
  create_review_item: { tier: "stable", since: 1 },
  create_lesson_handoff: { tier: "experimental", since: 2 },
};

// The MCP server's own review session (the external agent's review sitting maps to one server run).
// Created lazily on the first record_outcome so a read-only client (get_due_reviews only) never
// writes a session. Idempotent via learnTrack (create-or-reopen) + a single open Activity reused for
// every record this run. record_outcome needs a real Activity (item_attempts.activity_id is an FK)
// and a session with an Episode (the attempt's moment anchors there) — bootstrapping one keeps the
// write path the ordinary record route, not a special case.
const MCP_TRACK = "track:mcp-review";
const MCP_TOPIC = "MCP review";

export type McpReviewState = { session: string; activity: string } | undefined;

function unwrap(
  res: DispatchResponse,
): { ok: true; value: unknown } | { ok: false; message: string } {
  if (res.result.outcome === "ok") return { ok: true, value: res.result.value };
  if (res.result.outcome === "refusal") return { ok: false, message: res.result.refusal.reason };
  return { ok: false, message: res.result.error.message };
}

// One MCP tool result: the JSON-RPC content the SDK returns to the host client. A failure surfaces
// as an error result (isError) carrying the daemon's message, never a thrown exception across the
// transport — an external agent reads the refusal/error text and adjusts.
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
function textResult(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}
function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

// get_due_reviews: the scheduled Items whose FSRS due time has arrived (the review queue). A 1:1
// proxy over the `dueReviews` read. Returns a small per-Item shape — id, prompt, the linked Concepts
// — the learner-model surface an external agent reads, never the full stored Item (the rubric/answer
// stay daemon-side).
export async function getDueReviews(caller: McpCaller, nowMs: number): Promise<ToolResult> {
  const res = unwrap(await caller.send("dueReviews", {}, nowMs));
  if (!res.ok) return errorResult(res.message);
  const items = z.array(ItemSchema).parse(res.value);
  return textResult({
    count: items.length,
    due: items.map((i) => ({ item: i.id, prompt: i.prompt, concepts: i.conceptLinks })),
  });
}

// get_learner_profile: the learner-model read surface — the due-review picture plus mastery per
// Concept the due Items touch. Maps onto dueReviews + mastery; no agent, no tokens. Mastery is the
// honest two-number view (coverage × retention); an unexplored Concept reports undefined mastery,
// never a fake zero.
export async function getLearnerProfile(caller: McpCaller, nowMs: number): Promise<ToolResult> {
  const dueRes = unwrap(await caller.send("dueReviews", {}, nowMs));
  if (!dueRes.ok) return errorResult(dueRes.message);
  const items = z.array(ItemSchema).parse(dueRes.value);
  const concepts = [...new Set(items.flatMap((i) => i.conceptLinks))];
  const mastery: { concept: string; mastery: number | null; coverage: number }[] = [];
  for (const concept of concepts) {
    const mRes = unwrap(await caller.send("mastery", { concept }, nowMs));
    if (!mRes.ok) continue; // a concept the read can't resolve is simply omitted, never a hard fail
    const m = mRes.value as { coverage: number; mastery: number | undefined };
    mastery.push({ concept, mastery: m.mastery ?? null, coverage: m.coverage });
  }
  return textResult({ dueCount: items.length, concepts: mastery });
}

// The outcome an external agent may self-assert through record_outcome. A judged GradeReport is NOT
// admissible: judged grading is the daemon judge's job behind the Grader seam (a guessing external
// judge corrupts months of scheduling), so the tool boundary refuses it with a helpful message. A
// self-asserted four-button grade or a deterministic correct/incorrect is fine — both are honest
// learner-side facts, recorded as an ordinary attempt Signal through the Registrar.
const RecordOutcomeInput = {
  item: z.string(),
  // Exactly one of `selfGrade` (the four-button scale) or `correct` (deterministic) — the two
  // admissible, non-judged outcome shapes. Both optional in the schema; the handler refuses neither-
  // or-both with a helpful message rather than guessing.
  selfGrade: z.enum(["again", "hard", "good", "easy"]).optional(),
  correct: z.boolean().optional(),
};

// record_outcome: submit a review attempt for an Item. Carries context 'review' always (this is the
// review surface, never a lesson). The outcome is self-asserted or deterministic — a judged
// GradeReport is refused at the boundary. The write rides the ordinary `record` route as the `mcp`
// caller, so the Registrar's rules (the Item must exist, etc.) apply exactly as for any client.
export async function recordOutcome(
  caller: McpCaller,
  ensureSession: () => Promise<{ session: string; activity: string }>,
  input: { item: string; selfGrade?: "again" | "hard" | "good" | "easy"; correct?: boolean },
  nowMs: number,
): Promise<ToolResult> {
  const hasSelf = input.selfGrade !== undefined;
  const hasDet = input.correct !== undefined;
  if (hasSelf === hasDet) {
    return errorResult(
      "record_outcome needs exactly one of `selfGrade` (a self-asserted again|hard|good|easy) or " +
        "`correct` (a deterministic true|false). A judged GradeReport is not accepted over MCP — " +
        "judged grading is the daemon judge's job behind the Grader seam.",
    );
  }
  const { session, activity } = await ensureSession();
  const outcome: Extract<Signal, { kind: "attempted" }>["outcome"] =
    input.selfGrade !== undefined
      ? { adapter: "self_asserted", selfGrade: input.selfGrade }
      : { adapter: "deterministic", correct: input.correct ?? false };
  const signal: Signal = {
    kind: "attempted",
    item: input.item,
    activity,
    response: "(mcp)",
    outcome,
    hintsUsed: 0,
    context: "review",
  };
  const res = unwrap(await caller.send("record", { signal, session }, nowMs));
  if (!res.ok) return errorResult(res.message);
  return textResult({ recorded: true, item: input.item });
}

// A stable id slug from a human label (mirrors flow.ts's slugTrack / dispatch.ts's slugSubject — each
// owns its tiny copy so the prefix stays local to the id scheme). Used for the Concept id, which is a
// real upsert (ON CONFLICT) so a label collision is a benign re-label, not a lost record. The Item id
// is content-addressed instead (see createReviewItem) — propose is NOT an upsert, so two distinct
// cards must never slug to one id.
function slug(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "untitled"
  );
}

// What create_review_item accepts: a Concept label, the flashcard front (the Item prompt) and back (the
// answer), and an OPTIONAL pre-authored hint ladder. concept/front/back are non-empty strings; hints,
// when present, is an array of strings the handler coerces to exactly the 3 levels the schema requires.
const CreateReviewItemInput = {
  concept: z.string().min(1),
  front: z.string().min(1),
  back: z.string().min(1),
  hints: z.array(z.string()).optional(),
};

// Build the 3-level ladder the HintLadder schema requires (levels 1,2,3). When the caller supplied
// hints we take its first three (padding any missing OR BLANK rung with the synthesized one); absent,
// we synthesize a SIMPLE HONEST progressive reveal from `back` — L1 a recall nudge, L2 the first
// ~third, L3 the first ~half. We slice a non-empty prefix (Hint.text is min-length 1) and never
// fabricate a pedagogically dishonest hint: every rung is either the learner's own text or a literal
// prefix of the answer they wrote. A blank supplied rung falls through to the synthesized one (not the
// empty string), so a sparse hints array never produces an empty-text rung the schema would reject.
function buildHintLadder(concept: string, back: string, supplied?: string[]): HintLadder {
  const prefix = (frac: number): string => {
    const n = Math.max(1, Math.ceil(back.length * frac));
    return back.slice(0, n);
  };
  const synthesized = [`Recall what you learned about ${concept}`, prefix(1 / 3), prefix(1 / 2)];
  const texts = [0, 1, 2].map((i) => {
    const s = supplied?.[i];
    return s?.trim() ? s : synthesized[i];
  });
  return texts.map((text, i) => ({ level: i + 1, text })) as HintLadder;
}

// create_review_item: turn "what you just did" into a real reviewable flashcard Item that enters the
// FSRS queue and surfaces in native review (get_due_reviews / `tuitor`). Mirrors recordOutcome's shape
// — it reuses the same lazy review session+activity bootstrap, then walks the live authoring path the
// tutor walks: upsertConcept → propose a flashcard → ratify kept → schedule. `front` rides the Item
// `prompt` and `back` the flashcard body (native review reconstructs front=prompt, back=body.back, so
// artifactRef props stay empty). Any refusal surfaces as a helpful MCP error, never a silent failure.
//
// RESTRICTION (ADR-0016/0023/0027): this DOES restrict the review session. `front`/`back`/`hints` are
// TEXT of unknown provenance — a foreign coding agent (Claude Code) summarized material it read (a
// diff, a repo) — which is exactly the carrier ADR-0027 names (unlike record_outcome, which writes
// only numbers, so it correctly does not restrict). ADR-0016 forbids a "but it's the learner's own
// source" exemption, and ADR-0023 restricts ingested material by default; we mirror the `tuitor learn
// <file>` ingestion restriction (index.ts) on the same restrictSession seam, so the authored
// Concept/Item are born untrusted and re-restrict whoever loads them later. The session never runs T3,
// so the T2 cap costs nothing here — the only effect is the memory-out propagation ADR-0027 guarantees.
export async function createReviewItem(
  caller: McpCaller,
  ensureSession: () => Promise<{ session: string; activity: string }>,
  input: { concept: string; front: string; back: string; hints?: string[] },
  nowMs: number,
): Promise<ToolResult> {
  const { session, activity } = await ensureSession();
  const conceptId = `mcp-concept:${slug(input.concept)}`;
  // Content-address the Item id: propose is NOT an upsert, so a readable `slug(front)` id would let two
  // DIFFERENT cards collide onto one id ("What is X?" and "What is X!" slug identically) — silently
  // dropping the second and crashing on the UNIQUE violation. Hashing concept+front+back means
  // identical content re-saves to the same id (idempotent below), and any difference gets its own id.
  const itemId = `mcp-item:${createHash("sha256")
    .update(`${input.concept} ${input.front} ${input.back}`)
    .digest("hex")
    .slice(0, 16)}`;

  // Foreign-agent text just crossed into this session — restrict it (see the RESTRICTION note above)
  // before authoring anything, so the Concept and Item are both born untrusted.
  const restrictRes = unwrap(
    await caller.send(
      "restrictSession",
      {
        session,
        cause: { origin: "ingestion", detail: `mcp create_review_item: ${input.concept}` },
      },
      nowMs,
    ),
  );
  if (!restrictRes.ok) return errorResult(restrictRes.message);

  // Idempotent re-save: this exact card (same content hash) is already in the queue — return success
  // without re-proposing (propose would refuse the duplicate id). itemState returns null for a
  // not-yet-authored Item.
  const existing = unwrap(await caller.send("itemState", { item: itemId }, nowMs));
  if (existing.ok && existing.value !== null) {
    return textResult({ item: itemId, concept: conceptId, scheduled: true, alreadyExisted: true });
  }

  const hints = buildHintLadder(input.concept, input.back, input.hints);

  // Pass MCP_TRACK explicitly: the route resolves the Track from the session when `track` is omitted,
  // but the review session is the MCP review Track and naming it is the safe, intent-revealing thing.
  const conceptRes = unwrap(
    await caller.send(
      "upsertConcept",
      { id: conceptId, label: input.concept, track: MCP_TRACK, prereqs: [], session },
      nowMs,
    ),
  );
  if (!conceptRes.ok) return errorResult(conceptRes.message);

  const proposeRes = unwrap(
    await caller.send(
      "propose",
      {
        proposal: {
          id: itemId,
          graderType: "self_asserted",
          prompt: input.front,
          body: { format: "flashcard", back: input.back },
          hints,
          artifactRef: { artifact: "prefab", name: "flashcard", props: {} },
          conceptLinks: [conceptId],
          activityId: activity,
        },
        session,
      },
      nowMs,
    ),
  );
  if (!proposeRes.ok) return errorResult(proposeRes.message);

  // ratify/schedule carry no session in params (the daemon reads it from context for ratify; schedule
  // needs none) — only the Item id, exactly as the live tutor's ratify/schedule tools do.
  const ratifyRes = unwrap(await caller.send("ratify", { item: itemId, verdict: "kept" }, nowMs));
  if (!ratifyRes.ok) return errorResult(ratifyRes.message);
  const scheduleRes = unwrap(await caller.send("schedule", { item: itemId }, nowMs));
  if (!scheduleRes.ok) return errorResult(scheduleRes.message);

  return textResult({ item: itemId, concept: conceptId, scheduled: true });
}

// What create_lesson_handoff accepts (MCP surface v2, EXPERIMENTAL): the flagship "teach me what you
// just did" payload (plans/04 §7, roadmap/04 v0.4 exit #2). `title` is the CLEAN human topic that
// names the Track on the learner's dashboard — a short noun phrase ("The auth-flow refactor"), never
// raw prompt text (the live-dogfood track-hygiene finding: 18 tracks titled by shouted prompts).
// `summary` is what the coding agent did, journaled as the handoff's restriction cause (provenance of
// where these cards came from). `items` is the handful of flashcards the lesson seed mints — capped at
// 20 because a handoff is a seed, not a dump (a foreign agent must not flood the review queue; the cap
// can widen later, which is additive). `source` names the handing-off agent (e.g. "claude-code").
const HandoffItemInput = z.object({
  front: z.string().min(1),
  back: z.string().min(1),
  concept: z.string().min(1).optional(),
});
const CreateLessonHandoffInput = {
  title: z.string().min(1),
  summary: z.string().min(1),
  items: z.array(HandoffItemInput).min(1).max(20),
  source: z.string().min(1).optional(),
};

// create_lesson_handoff: a coding agent finished a change and hands TUItor "teach the human what I
// just did" — the summary + a handful of {front, back, concept?} cards become a review-ready lesson
// seed: one Track (created-or-reopened by clean title, so re-handoffs on the same topic land in the
// same Track, never a near-duplicate) holding real scheduled Items. The learner's next `tuitor` visit
// shows the Track on the dashboard naturally — no dashboard code knows this tool exists.
//
// Every Item walks the SAME authoring path createReviewItem walks (upsertConcept → propose → ratify →
// schedule, all through Dispatch as the `mcp` caller — nobody bypasses the Registrar), inside a fresh
// per-handoff session on the handoff Track itself. That session is restricted FIRST (the same
// restrictSession seam, origin "ingestion"): the title/summary/cards are foreign-agent text — exactly
// the ADR-0016/0023/0027 carrier createReviewItem's RESTRICTION note walks through — so the Track's
// Concepts and Items are all born untrusted and re-restrict whoever loads them later. Do not reorder
// the restrict below the authoring loop.
//
// Item ids are content-addressed within the Track (same collision reasoning as createReviewItem's
// itemId): re-sending the same handoff re-creates nothing (itemsExisting counts the skips), while a
// changed card gets its own id. A mid-loop refusal fails LOUD with the per-item position — the Items
// already minted are real and stay (each was fully proposed→ratified→scheduled), and the error names
// how far the handoff got so the caller can fix the payload and re-send idempotently.
export async function createLessonHandoff(
  caller: McpCaller,
  input: {
    title: string;
    summary: string;
    items: { front: string; back: string; concept?: string }[];
    source?: string;
  },
  nowMs: number,
): Promise<ToolResult> {
  // Normalize the title into the clean dashboard topic: trim + collapse runs of whitespace. min(1)
  // admits all-whitespace, so a blank-after-trim title is refused here, not stored as an empty Track.
  const title = input.title.trim().replace(/\s+/g, " ");
  if (!title) {
    return errorResult(
      "create_lesson_handoff needs a non-blank `title` — it names the Track on the learner's dashboard.",
    );
  }
  const track = `track:handoff:${slug(title)}`;
  // Per-handoff session + activity ids, minted like runMcp's review bootstrap (`mcp:${now}`): the
  // slug keys concurrent different-title handoffs apart; nowMs keys repeat handoffs apart.
  const session = `mcp-handoff:${slug(title)}:${nowMs}`;
  const activity = `mcp-handoff-act:${slug(title)}:${nowMs}`;

  // Create-or-reopen the Track by its clean title and open this handoff's own session on it (the same
  // learnTrack create-or-reopen `tuitor learn` uses — a re-handoff resumes the Track, it never forks a
  // duplicate). The session override threads this session into the envelope context on EVERY call
  // below, so ratify (which reads session from context) anchors to the handoff, not the shared review
  // session a prior record_outcome may have bootstrapped.
  const trackRes = unwrap(
    await caller.send("learnTrack", { track, topic: title, session }, nowMs, session),
  );
  if (!trackRes.ok) return errorResult(trackRes.message);
  const actRes = unwrap(
    await caller.send("openActivity", { id: activity, session, kind: "review" }, nowMs, session),
  );
  if (!actRes.ok) return errorResult(actRes.message);

  // Foreign-agent text just crossed in — restrict before authoring anything (see the header note).
  // The journaled cause carries the handoff's provenance: who handed it off and what they said they
  // did (summary clipped so the Journal row stays a row, not a document).
  const summaryClip =
    input.summary.length > 240 ? `${input.summary.slice(0, 240)}…` : input.summary;
  const restrictRes = unwrap(
    await caller.send(
      "restrictSession",
      {
        session,
        cause: {
          origin: "ingestion",
          detail: `mcp create_lesson_handoff${input.source ? ` (${input.source})` : ""}: ${title} — ${summaryClip}`,
        },
      },
      nowMs,
      session,
    ),
  );
  if (!restrictRes.ok) return errorResult(restrictRes.message);

  let itemsCreated = 0;
  let itemsExisting = 0;
  for (const [i, card] of input.items.entries()) {
    // A card with no concept label belongs to the handoff's headline topic. Concept ids are scoped
    // under the Track slug so a handoff's "error handling" never collides with (and re-labels) another
    // Track's Concept of the same name — upsertConcept is a real upsert, so shared ids would migrate.
    const conceptLabel = (card.concept ?? title).trim().replace(/\s+/g, " ") || title;
    const conceptId = `handoff-concept:${slug(title)}:${slug(conceptLabel)}`;
    // NUL separators, not spaces (same reason as createReviewItem's id hash): with plain spaces two
    // DIFFERENT cards can collide across field boundaries ({front:"closure",back:"captures env"} vs
    // {front:"closure captures",back:"env"}) and the second would be silently skipped as "existing".
    const itemId = `handoff-item:${createHash("sha256")
      .update([track, conceptLabel, card.front, card.back].join("\0"))
      .digest("hex")
      .slice(0, 16)}`;
    const fail = (message: string): ToolResult =>
      errorResult(
        `create_lesson_handoff failed at item ${i + 1}/${input.items.length} ` +
          `(${itemsCreated} created so far, all real and scheduled): ${message}`,
      );

    // Idempotent re-send: this exact card is already SCHEDULED — skip, never re-propose (propose
    // would refuse the duplicate id). Mirrors createReviewItem's alreadyExisted check. A card at an
    // EARLIER status is a half-authored remnant of a failed prior send (propose landed, ratify or
    // schedule did not) — skipping it would strand it out of the queue forever, so resume the
    // remaining steps for it instead (review finding: skip-at-any-status silently lost such cards).
    const existing = unwrap(await caller.send("itemState", { item: itemId }, nowMs, session));
    const existingStatus =
      existing.ok && existing.value !== null
        ? (existing.value as { status: "proposed" | "ratified" | "scheduled" }).status
        : undefined;
    if (existingStatus === "scheduled") {
      itemsExisting++;
      continue;
    }

    // A card seen for the first time gets the full chain; a half-authored one resumes past what
    // already landed (its Concept upsert rode with the original propose).
    if (existingStatus === undefined) {
      const conceptRes = unwrap(
        await caller.send(
          "upsertConcept",
          { id: conceptId, label: conceptLabel, track, prereqs: [], session },
          nowMs,
          session,
        ),
      );
      if (!conceptRes.ok) return fail(conceptRes.message);

      const proposeRes = unwrap(
        await caller.send(
          "propose",
          {
            proposal: {
              id: itemId,
              graderType: "self_asserted",
              prompt: card.front,
              body: { format: "flashcard", back: card.back },
              hints: buildHintLadder(conceptLabel, card.back),
              artifactRef: { artifact: "prefab", name: "flashcard", props: {} },
              conceptLinks: [conceptId],
              activityId: activity,
            },
            session,
          },
          nowMs,
          session,
        ),
      );
      if (!proposeRes.ok) return fail(proposeRes.message);
    }

    if (existingStatus === undefined || existingStatus === "proposed") {
      const ratifyRes = unwrap(
        await caller.send("ratify", { item: itemId, verdict: "kept" }, nowMs, session),
      );
      if (!ratifyRes.ok) return fail(ratifyRes.message);
    }
    const scheduleRes = unwrap(await caller.send("schedule", { item: itemId }, nowMs, session));
    if (!scheduleRes.ok) return fail(scheduleRes.message);
    itemsCreated++;
  }

  return textResult({ track, title, itemsCreated, itemsExisting });
}

// Build the MCP server with the surface's tools registered over `caller`. `clock` supplies nowMs (a wall
// clock in production — the MCP server is a client, the daemon journals against its own injected
// clock). `ensureSession` lazily bootstraps the review session+activity on the first write. Pure
// wiring, no transport — the caller connects the returned server to a transport (stdio in
// production, an in-memory pair in tests).
export function buildMcpServer(
  caller: McpCaller,
  clock: () => number,
  ensureSession: () => Promise<{ session: string; activity: string }>,
): McpServer {
  const server = new McpServer({
    name: "tuitor-learner-model",
    version: `${MCP_SURFACE_VERSION}.0.0`,
  });
  server.registerTool(
    "get_due_reviews",
    {
      description:
        `${stabilityPrefix(MCP_SURFACE.get_due_reviews)} The learner's due review queue: scheduled ` +
        "Items whose spaced-repetition due time has arrived, as { item, prompt, concepts }. " +
        "Read-only; zero tokens.",
      inputSchema: {},
    },
    async () => getDueReviews(caller, clock()),
  );
  server.registerTool(
    "get_learner_profile",
    {
      description:
        `${stabilityPrefix(MCP_SURFACE.get_learner_profile)} The learner-model snapshot: due-review ` +
        "count plus per-Concept mastery (coverage × retention; null mastery means unexplored, never " +
        "failing). Read-only; zero tokens.",
      inputSchema: {},
    },
    async () => getLearnerProfile(caller, clock()),
  );
  server.registerTool(
    "record_outcome",
    {
      description:
        `${stabilityPrefix(MCP_SURFACE.record_outcome)} Record a review attempt for an Item. Provide ` +
        "exactly one of `selfGrade` (again|hard|good|easy) or `correct` (true|false). Recorded as an " +
        "ordinary review attempt through the Registrar — a judged GradeReport is NOT accepted here " +
        "(that is the daemon judge's job). Zero tokens.",
      inputSchema: RecordOutcomeInput,
    },
    async (input) => recordOutcome(caller, ensureSession, input, clock()),
  );
  server.registerTool(
    "create_review_item",
    {
      description:
        `${stabilityPrefix(MCP_SURFACE.create_review_item)} Turn 'what you just did' into a real ` +
        "reviewable flashcard Item that enters the spaced-repetition queue and surfaces in native " +
        "review. Give a `concept` label, a `front` (the prompt/question) and `back` (the answer); " +
        "optional `hints` (a progressive ladder — if omitted, a simple 3-level ladder is synthesized " +
        "from `back`). Authors the Item the same way the tutor does (propose → ratify → schedule), " +
        "as the learner's own pedagogy. Zero tokens.",
      inputSchema: CreateReviewItemInput,
    },
    async (input) => createReviewItem(caller, ensureSession, input, clock()),
  );
  server.registerTool(
    "create_lesson_handoff",
    {
      description:
        `${stabilityPrefix(MCP_SURFACE.create_lesson_handoff)} The flagship handoff: you (a coding ` +
        "agent) just finished a change — hand the human a review-ready lesson seed on it. Give a " +
        "clean `title` (a short human topic naming the Track on the learner's dashboard — never raw " +
        "prompt text), a `summary` of what you did, and `items`: a handful (max 20) of {front, back, " +
        "concept?} flashcards. Creates-or-reopens one Track and authors every Item through the same " +
        "propose → ratify → schedule path the tutor uses; the learner's next `tuitor` visit offers " +
        "the lesson. Idempotent per card (re-sends skip, counted in `itemsExisting`). Returns " +
        "{ track, title, itemsCreated, itemsExisting }. Zero tokens.",
      inputSchema: CreateLessonHandoffInput,
    },
    async (input) => createLessonHandoff(caller, input, clock()),
  );
  return server;
}

// Wrap a live socket Conn as an McpCaller. The MCP server is the renderer-role learner side over the
// `mcp` caller; it injects the review session into the context+params of writes (reads carry no
// session), unless the handler named its own session for the call (the handoff's per-call override —
// see McpCaller). callId is counter-backed so journal partitioning is stable per server run.
function socketMcpCaller(conn: Conn, sessionRef: () => string | undefined): McpCaller {
  let n = 0;
  return {
    send(method, params, nowMs, sessionOverride) {
      const session = sessionOverride ?? sessionRef();
      const withSession = session && "session" in params ? { ...params, session } : params;
      return call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `mcp-${n++}`,
        caller: "mcp",
        method,
        params: withSession,
        context: session ? { nowMs, session } : { nowMs },
      });
    },
  };
}

// `tuitor mcp`: run the learner-model MCP server over stdio. Auto-spawns the daemon
// (connectOrSpawn) like every other CLI path, then serves JSON-RPC on stdin/stdout until the host
// client closes the transport. The review session+activity bootstrap is lazy (first write only), so
// a host that only reads never opens a session.
export async function runMcp(env: Record<string, string | undefined> = process.env): Promise<void> {
  const conn = await connectOrSpawn(env);
  const clock = () => Date.now();
  let review: McpReviewState;
  const caller = socketMcpCaller(conn, () => review?.session);

  // Bootstrap the review session+activity once, idempotently. learnTrack creates-or-reopens the MCP
  // review Track and opens a fresh session; openActivity opens the review Activity the attempts
  // anchor to. Reused for every record this server run.
  const ensureSession = async (): Promise<{ session: string; activity: string }> => {
    if (review) return review;
    const now = clock();
    const session = `mcp:${now}`;
    const activity = `mcp-act:${now}`;
    // A failed bootstrap must surface here, not as a confusing FK error on the first record_outcome
    // (CLAUDE.md: never swallow). Memoize `review` only after both steps succeed.
    const track = unwrap(
      await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `mcp-boot-track`,
        caller: "mcp",
        method: "learnTrack",
        params: { track: MCP_TRACK, topic: MCP_TOPIC, session },
        context: { nowMs: now, session },
      }),
    );
    if (!track.ok) throw new Error(`MCP review bootstrap failed at learnTrack: ${track.message}`);
    const act = unwrap(
      await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `mcp-boot-act`,
        caller: "mcp",
        method: "openActivity",
        params: { id: activity, session, kind: "review" },
        context: { nowMs: now, session },
      }),
    );
    if (!act.ok) throw new Error(`MCP review bootstrap failed at openActivity: ${act.message}`);
    review = { session, activity };
    return review;
  };

  const server = buildMcpServer(caller, clock, ensureSession);
  const transport = new StdioServerTransport();
  // Closing the transport (the host client disconnected) ends the server run; drop the socket too.
  transport.onclose = () => {
    disconnect(conn);
    process.exit(0);
  };
  await server.connect(transport);
}

// Re-exported so tests share the Item type without importing schemas twice.
export type { Item };

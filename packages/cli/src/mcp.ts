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
// PUBLIC protocol surface: a stdio MCP server exposing four tools — get_due_reviews,
// get_learner_profile, record_outcome, create_review_item — each a thin 1:1 proxy over the daemon
// socket as the `mcp` caller. STABLE as of v1.0 (the surface freeze, roadmap 06): the tool names,
// their input shapes, and their output JSON are frozen under the additive-evolution guarantee
// (docs/STABILITY.md) — new tools/fields APPEND, nothing is repurposed, and removal of any frozen
// surface requires a published deprecation cycle. Nobody bypasses the Registrar: a write is an
// ordinary attempt Signal through the `record` route, and the tool boundary refuses anything an
// external agent must not submit (a judged GradeReport). Zero-token by construction — it never wakes
// the tutor or the judge, it only reads and records.
//
// Auth/transport: stdio (the host MCP client spawns `tuitor mcp` and speaks JSON-RPC over its
// stdin/stdout). The daemon is auto-spawned like every other CLI path (connectOrSpawn). The MCP
// server is an ordinary unprivileged Dispatch client; the socket's filesystem-permission boundary is
// the real boundary, the same one the renderer and agent cross.

// The MCP surface version (the versioned changelog contract, docs/STABILITY.md). This is the
// learner-model MCP surface's OWN version, separate from the CLI package version and the wire
// PROTOCOL_VERSION: it bumps when a tool is added, a field is added, or a deprecation cycle
// completes — never silently, and every bump lands in CHANGELOG.md under the MCP heading. v1 is the
// frozen surface graduated at TUItor v1.0.
export const MCP_SURFACE_VERSION = 1;

// One tool's stability declaration on the frozen surface (roadmap 06 surface freeze). `tier` is the
// stability tier the host client can trust (`stable` since v1.0); `since` is the surface version the
// tool was introduced (the changelog contract); `deprecated`, when present, is the additive
// deprecation marker — a tool is NEVER removed silently, it is first marked here, surfaced in its
// description, and removed only after the stated cycle (docs/STABILITY.md). The marker is data, so a
// host client (and the changelog) reads the deprecation uniformly. A field-level deprecation works
// the same way: the marker lives in the field's description, additive to the input schema.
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
  return `${s.tier.toUpperCase()} (MCP surface v${MCP_SURFACE_VERSION}).`;
}

// The Dispatch seam the tool handlers run over — send a method + params, get a response. The socket
// client satisfies it in production; a recording stub satisfies it in tests, so the handlers are
// testable against a real daemon socket without ever constructing the MCP transport.
export interface McpCaller {
  send(method: string, params: Record<string, unknown>, nowMs: number): Promise<DispatchResponse>;
}

// The frozen MCP surface: one ToolStability declaration per tool (the versioned changelog contract,
// docs/STABILITY.md). All four tools are STABLE since surface v1 (the v1.0 freeze). To deprecate a
// tool additively, set its `deprecated` marker here — `stabilityPrefix` then surfaces it at the tool
// boundary, and the tool keeps working through the stated removal cycle. A NEW tool appends a row
// with `since: 2` (and bumps MCP_SURFACE_VERSION) — never repurposing an existing one. Exported so
// the surface contract is testable (the graduated-surface + deprecation-round-trip tests read it).
export const MCP_SURFACE: Record<
  "get_due_reviews" | "get_learner_profile" | "record_outcome" | "create_review_item",
  ToolStability
> = {
  get_due_reviews: { tier: "stable", since: 1 },
  get_learner_profile: { tier: "stable", since: 1 },
  record_outcome: { tier: "stable", since: 1 },
  create_review_item: { tier: "stable", since: 1 },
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

// Build the MCP server with the three tools registered over `caller`. `clock` supplies nowMs (a wall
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
  return server;
}

// Wrap a live socket Conn as an McpCaller. The MCP server is the renderer-role learner side over the
// `mcp` caller; it injects the review session into the context+params of writes (reads carry no
// session). callId is counter-backed so journal partitioning is stable per server run.
function socketMcpCaller(conn: Conn, sessionRef: () => string | undefined): McpCaller {
  let n = 0;
  return {
    send(method, params, nowMs) {
      const session = sessionRef();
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

import type { Database } from "bun:sqlite";
import {
  AnswerParams,
  type Caller,
  type CodeTask,
  DIGEST_VERSION,
  type Digest,
  type DispatchRequest,
  DispatchRequest as DispatchRequestSchema,
  type DispatchResponse,
  type LevelChange,
  type LiveOp,
  PROTOCOL_VERSION,
  type Refusal,
  RemoveAnchorParams,
  RemovePreferenceParams,
  ReviewCardParams,
  type RunLanguage,
  RunRequest,
  type RunResult,
  SaveAnchorParams,
  SaveDraftParams,
  SavePreferenceParams,
  SessionPosture,
  type SessionUsage,
  SetFocusParams,
  ShowStepParams,
  SideQuestionParams,
  TrackSource,
  TutorTurnParams,
  UpdatePlanParams,
  UsageReport,
} from "@tuitor/schemas";
import { createFileScope } from "@tuitor/tools";
import { z } from "zod";
import { type AgentHandle, type AgentSpawnConfig, spawnAgent } from "./agent-supervisor";
import {
  type ContainerSpawn,
  type ContainerSpawnAsync,
  isContainerLanguage,
  runContainer,
  runContainerAsync,
  runnableLanguagesFor,
  sentinelFor,
  testSourceFor,
} from "./container-runner";
import { Journal } from "./journal";
import { Registrar, type Result } from "./registrar";
import { Sandbox } from "./sandbox";
import { type RunTests, testRunOf } from "./turn-rules";

// A Digest sink: where a session's Digests go. The server registers one per subscribed session (the
// agent's socket, which sent a Subscribe frame). The sink is push-only; the daemon never blocks on it.
export type DigestSink = (digest: Digest) => void;

// A live sink: where a session's live-screen pushes go. The server registers one per live renderer
// (a subscribe_live frame). Delivery only, never a source of truth: the screen pulls the Track's
// state from the record when it opens. A session with no live renderer drops its pushes. Push-only.
export type LiveSink = (op: LiveOp) => void;

// What Dispatch needs to spawn the per-session agent child (ADR-0017, design §2). The socket path and
// data dir are the daemon's own (the agent connects back over the same socket and reads OAuth creds
// from <dataDir>/auth.json); `spawn` is the supervisor factory, injectable so a test stands a trivial
// token-free process in for the real pi agent. Omitted by callers that never start an agent.
export type DispatchOptions = {
  socketPath?: string;
  dataDir?: string;
  spawn?: (config: AgentSpawnConfig) => AgentHandle;
  // Injectable environment, container spawners, and timeout for testing the opt-in Podman runner.
  env?: Record<string, string | undefined>;
  containerSpawn?: ContainerSpawn;
  containerSpawnAsync?: ContainerSpawnAsync;
  containerTimeoutMs?: number;
};

// Dispatch (CONTEXT; doc 6 §3, §7): the single typed front door. Every client call rides a
// DispatchRequest envelope and gets a DispatchResponse back. Dispatch validates the envelope and the
// method params against @tuitor/schemas, routes to the Registrar, and writes the Journal. Invalid or
// unknown calls produce Refusals, never throws (a Refusal is a correct, structured return value
// carrying permitted alternatives).
//
// The clock and any randomness are injected through the request context (ADR-0010): no ambient
// Date.now or Math.random anywhere on the call path, so recorded sessions replay byte-identically.
// The Registrar's own clock is wired to read the in-flight context, so a single injected `nowMs`
// drives every timestamp a call writes.

// How many due cards one `tuitor review` sitting takes at most.
const REVIEW_SIZE = 20;

// The daemon-instance services a route reaches beyond the Registrar: the sandbox runs precomputed
// for the call, the wake of the session's agent, the push to its live screen, the agent-child lifecycle
// and the cost meter. Every closure binds the live Dispatch, so a route acts on the one authoritative
// copy.
type DaemonCtx = {
  // The sandbox or container run precomputed BEFORE the transaction (runs are not transactional).
  // A key that was not precomputed is a programming error: it throws.
  ran: (key: string) => RunResult;
  // Run code against a code question's tests, on the precomputed runs.
  runTests: RunTests;
  // Mark a session as opted into rootless Podman execution (`--allow-exec`).
  enableExec: (session: string) => void;
  // Code-enforced session allowlists of user-named local paths and URLs (Spec 20 PR 3).
  setScope: (session: string, paths?: string[], urls?: string[]) => void;
  addAllowedPath: (session: string, realPath: string) => void;
  allowedPaths: (session: string) => string[];
  allowedUrls: (session: string) => string[];
  // Which code languages this session can execute (JS/TS by default, plus Python/C/Rust with Podman).
  runnableLanguages: (session: string) => RunLanguage[];
  // Wake the session's agent with the learner's words (staged; flushed after commit).
  wake: (session: string, text: string) => void;
  // Wake the session's agent for a non-destructive side clarification without closing the open question.
  wakeSide: (session: string, question: string, draft?: string) => void;
  // Push the Track's new state, with what the call changed on the skill map, to the session's live screen
  // (staged; flushed after commit).
  pushState: (session: string, changes: LevelChange[]) => void;
  // Fold the write-ahead log into the database file and empty it (staged; runs after commit).
  emptyWal: () => void;
  // Has this session been opened? startAgent refuses against a non-session so a stale/mistyped id
  // cannot spawn a stray child.
  sessionExists: (session: string) => boolean;
  // Spawn (once) the session's agent child; idempotent — a live agent is a no-op.
  startAgent: (
    session: string,
    overrides?: { provider?: string; model?: string; reasoningEffort?: string },
  ) => { spawned: boolean };
  // Fold one model call's usage into the session cumulative, which the status bar shows.
  reportUsage: (session: string, report: UsageReport) => SessionUsage;
};

type RouteCtx = { reg: Registrar; daemon: DaemonCtx };

// A route binds a method name to its param schema and a handler. `session` is the calling session
// from the request context ("" when the request names none).
type Route<P> = {
  params: z.ZodType<P>;
  handle: (ctx: RouteCtx, p: P, session: string) => Result<unknown>;
  // The callers a route admits. Absent → any known caller may call it. A non-admitted caller is
  // Refused after the route lookup, before the handler runs.
  callers?: readonly Caller[];
  // A read changes nothing, so the journal does not keep it: the record is rebuilt from the other calls.
  read?: true;
};

function route<P>(r: Route<P>): Route<P> {
  return r;
}

const ok = <T>(value: T): Result<T> => ({ ok: true, value });

function refuseResult(
  refused: string,
  reason: string,
  permitted: Refusal["permitted"] = [],
): Result<never> {
  return { ok: false, refusal: { refused, reason, permitted } };
}

// startAgent params (ADR-0017, design §2): the CLI calls this after opening a lesson session; the
// daemon spawns the model tutor for it. Non-secret provider/model/effort overrides ride here so
// changing them on a new session works without restarting tuitord (secrets stay out of Dispatch).
const StartAgentParams = z.object({
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  reasoningEffort: z.enum(["off", "minimal", "low", "medium", "high"]).optional(),
});

// agentText params: the agent forwards a message from the tutor that is not a turn (the answer in an
// `ask` session, or why a turn failed). The daemon pushes it straight to the session's live sink as a
// `text` op: never journaled, never stored. Agent-caller only.
const AgentTextParams = z.object({ text: z.string() });
// Ephemeral streaming deltas & tool status (PR 2): pushed straight to the live sink, NEVER journaled.
const AgentStreamParams = z.union([
  z.object({
    streamId: z.string().min(1),
    channel: z.enum(["explain", "text"]),
    delta: z.string().min(1),
  }),
  z.object({
    streamId: z.string().min(1),
    reset: z.literal(true),
  }),
]);
const AgentStatusParams = z.object({ label: z.string().min(1).max(80) });

const ROUTES = {
  // `tuitor learn "<topic>"` and `tuitor ask`: create the Track if absent, else reopen it (learn
  // creates-or-reopens), then open the fresh Session this sitting runs in. The CLI mints both ids so
  // they are stable for the Journal.
  learnTrack: route({
    params: z.object({
      track: z.string(),
      topic: z.string(),
      session: z.string(),
      // The sitting's posture: `ask`→"answer" (a plain chat), `learn`→"teach" (the Socratic loop).
      posture: SessionPosture.optional(),
      // The level the Socratic loop aims for (default 4; `--mastery` asks for 5).
      targetLevel: z.number().int().min(1).max(5).optional(),
      // Optional source files attached via `--file`, `--dir`, or `--diff`.
      sources: z.array(TrackSource).max(20).optional(),
      // Optional concept id or label to focus on an existing course with a plan.
      focusConcept: z.string().min(1).optional(),
      // Opt in to rootless Podman container execution (Python, C, Rust) for this session.
      allowExec: z.boolean().optional(),
      // Code-enforced session allowlist of user-named local paths and verbatim URLs (Spec 20 PR 3).
      allowedPaths: z.array(z.string().min(1)).max(32).optional(),
      allowedUrls: z.array(z.string().min(1)).max(32).optional(),
    }),
    handle: ({ reg, daemon }, p) => {
      if (p.sources && p.sources.length > 0) {
        const total = p.sources.reduce((sum, s) => sum + s.content.length, 0);
        if (total > 64_000) {
          return refuseResult(
            "learnTrack",
            `attached sources total ${total} characters (limit 64000); pass fewer or smaller files`,
          );
        }
        const paths = p.sources.map((s) => s.path);
        if (new Set(paths).size !== paths.length) {
          return refuseResult("learnTrack", "attached sources contain duplicate file paths");
        }
      }
      const existed = reg.trackExists(p.track);
      // Validate `--focus` BEFORE opening any Track or Session so invalid focus leaves no empty Track.
      let resolvedFocus: string | undefined;
      if (p.focusConcept !== undefined) {
        if (!existed) {
          return refuseResult(
            "learnTrack",
            "cannot focus a concept on a new course before it has a plan — start the course first, then use /focus or tuitor model",
          );
        }
        const resolved = reg.resolveConcept(p.track, p.focusConcept);
        if (!resolved.ok) return resolved;
        resolvedFocus = resolved.value.id;
      }
      if (!existed) reg.openTrack(p.track, p.topic);
      reg.openSession(p.session, p.track, p.posture);
      if (p.targetLevel !== undefined) reg.setTargetLevel(p.track, p.targetLevel);
      if (p.sources && p.sources.length > 0) reg.setTrackSources(p.track, p.sources);
      if (resolvedFocus !== undefined) reg.setFocus(p.track, resolvedFocus);
      if (p.allowExec) daemon.enableExec(p.session);
      if (
        (p.allowedPaths && p.allowedPaths.length > 0) ||
        (p.allowedUrls && p.allowedUrls.length > 0)
      ) {
        daemon.setScope(p.session, p.allowedPaths, p.allowedUrls);
      }
      return ok({ track: p.track, session: p.session, reopened: existed });
    },
  }),
  // A new Session on an existing Track: `tuitor resume`, home, `tuitor model` and `tuitor review`.
  openSession: route({
    params: z.object({ id: z.string(), track: z.string(), allowExec: z.boolean().optional() }),
    handle: ({ reg, daemon }, p) => {
      if (!reg.trackExists(p.track))
        return refuseResult("openSession", `track ${p.track} does not exist`);
      reg.openSession(p.id, p.track);
      if (p.allowExec) daemon.enableExec(p.id);
      return ok(undefined);
    },
  }),
  closeSession: route({
    params: z.object({ session: z.string() }),
    handle: ({ reg }, p) => ok(reg.closeSession(p.session)),
  }),
  // --- The Socratic turn loop (spec 12 §6) ---
  // trackState: the one read the agent and the renderer build every turn and every screen from.
  trackState: route({
    read: true,
    params: z.object({}),
    handle: ({ reg, daemon }, _p, session) => {
      if (!session) return refuseResult("trackState", "trackState must name its session");
      const res = reg.trackState(session, daemon.runnableLanguages(session));
      if (!res.ok) return res;
      const allowedPaths = daemon.allowedPaths(session);
      const allowedUrls = daemon.allowedUrls(session);
      const hasOtherTracks = reg.tracks().length > 1;
      return ok({
        ...res.value,
        ...(allowedPaths.length > 0 ? { allowedPaths } : {}),
        ...(allowedUrls.length > 0 ? { allowedUrls } : {}),
        ...(hasOtherTracks ? { hasOtherTracks: true } : {}),
      });
    },
  }),
  // tutorTurn: the model's whole turn. The Registrar checks it against the teaching rules (a Refusal
  // carries the reason back to the model) and records it; the new state and what the turn changed on
  // the skill map are pushed to the live screen.
  tutorTurn: route({
    params: TutorTurnParams,
    callers: ["agent"],
    handle: ({ reg, daemon }, p, session) => {
      if (!session) return refuseResult("tutorTurn", "a tutor turn must name its session");
      const recorded = reg.recordTutorTurn(session, p, daemon.runTests);
      if (recorded.ok) daemon.pushState(session, recorded.value.changes);
      return recorded;
    },
  }),
  // answer: the learner's action in the loop. In an `ask` sitting it is a plain message to the tutor;
  // in a lesson it is the reply to the open question, which it names (graded here when it picks a
  // multiple-choice option). Either way it wakes the tutor at once. A recorded reply pushes the new state
  // to the screen (the verdict of a multiple-choice reply shows at once); `recorded: false` means nothing
  // was stored (no question open, or the tutor already owes a turn) and the call only woke the tutor.
  answer: route({
    params: AnswerParams,
    callers: ["renderer"],
    handle: ({ reg, daemon }, p, session) => {
      if (!session) return refuseResult("answer", "an answer must name its session");
      const text = p.kind === "text" ? p.text : p.kind === "code" ? p.code : "just tell me";
      const recorded =
        reg.posture(session) === "answer"
          ? ok({ recorded: false as const })
          : reg.recordReply(session, p, daemon.runTests);
      if (!recorded.ok) return recorded;
      if (!recorded.value.recorded && "side" in recorded.value && recorded.value.side) {
        daemon.wakeSide(session, text, p.kind === "text" ? p.draft : undefined);
      } else {
        daemon.wake(session, text);
      }
      if (recorded.value.recorded) daemon.pushState(session, recorded.value.changes);
      return recorded;
    },
  }),
  // saveDraft: the screen closes while a code question is open; its code stays with the question. It is
  // not a reply: the question stays open and the tutor is not woken.
  saveDraft: route({
    params: SaveDraftParams,
    callers: ["renderer"],
    handle: ({ reg }, p, session) => {
      if (!session) return refuseResult("saveDraft", "a draft must name its session");
      return reg.saveDraft(session, p);
    },
  }),
  // showStep: the learner opens a step of the open question's solution. It is not a reply: the question
  // stays open and the tutor is not woken. The screen prints the step from the pushed state.
  showStep: route({
    params: ShowStepParams,
    callers: ["renderer"],
    handle: ({ reg, daemon }, p, session) => {
      if (!session) return refuseResult("showStep", "a step must name its session");
      const shown = reg.showStep(session, p);
      if (shown.ok) daemon.pushState(session, []);
      return shown;
    },
  }),
  // sideQuestion: a non-destructive clarifying question (`? <question>`) during the teach phase.
  // Records side help on the open turn row (so the Check counts as prompted) and wakes the tutor
  // for a plain-text clarification without closing the open question or editor.
  sideQuestion: route({
    params: SideQuestionParams,
    callers: ["renderer"],
    handle: ({ reg, daemon }, p, session) => {
      if (!session) return refuseResult("sideQuestion", "a side question must name its session");
      const recorded = reg.recordSideHelp(session);
      if (!recorded.ok) return recorded;
      daemon.wakeSide(session, p.question, p.draft);
      return ok({ asked: true, turn: recorded.value.turn });
    },
  }),
  // allowPath: explicit learner consent (`/read <path>`) granting read-only access to one local
  // file or directory for this session only. Validates through `createFileScope` (refuses missing,
  // secret, credential dotdirs, and broad OS/home directories loudly).
  allowPath: route({
    params: z.object({ path: z.string().min(1) }),
    callers: ["renderer"],
    handle: ({ daemon }, p, session) => {
      if (!session) return refuseResult("allowPath", "allowPath must name its session");
      const scope = createFileScope([p.path]);
      const granted = scope.files[0] ?? scope.dirs[0];
      if (!granted) {
        return refuseResult(
          "allowPath",
          `"${p.path}" does not exist or is a blocked secret/system directory`,
        );
      }
      daemon.addAllowedPath(session, granted);
      daemon.pushState(session, []);
      return ok({ path: granted });
    },
  }),
  // setFocus: focus a course on one Concept (or null to clear focus).
  setFocus: route({
    params: SetFocusParams,
    callers: ["renderer"],
    handle: ({ reg, daemon }, p, session) => {
      const track = p.track ?? (session ? reg.trackOfSession(session) : null);
      if (!track) return refuseResult("setFocus", "setFocus needs a track or active session");
      const res = reg.setFocus(track, p.concept);
      if (res.ok && session) daemon.pushState(session, []);
      return res;
    },
  }),
  // updatePlan: add or remove a Concept from an active Track's plan (kept within 4..10; refused in final/done).
  updatePlan: route({
    params: UpdatePlanParams,
    callers: ["renderer"],
    handle: ({ reg, daemon }, p, session) => {
      const track = p.track ?? (session ? reg.trackOfSession(session) : null);
      if (!track) return refuseResult("updatePlan", "updatePlan needs a track or active session");
      const res = reg.updatePlan(track, p);
      if (res.ok && session) daemon.pushState(session, []);
      return res;
    },
  }),
  // exportTrack: read-only export of a course's skill map, source list, and graded Q&A cards (`tuitor export`).
  exportTrack: route({
    read: true,
    params: z.object({ track: z.string() }),
    handle: ({ reg }, p) => reg.exportTrack(p.track),
  }),
  // dueCards: the cards due now across every Track (`tuitor review`).
  dueCards: route({
    read: true,
    params: z.object({}),
    handle: ({ reg }) => ok(reg.dueCards(REVIEW_SIZE)),
  }),
  // reviewCard: the learner's answer to one due card, graded and recorded as a review row of the
  // card's Track; the card is rescheduled. Offline: no tutor is involved.
  reviewCard: route({
    params: ReviewCardParams,
    callers: ["renderer"],
    handle: ({ reg, daemon }, p, session) => {
      if (!session) return refuseResult("reviewCard", "a review answer must name its session");
      return reg.reviewCard(session, p, daemon.runTests);
    },
  }),
  // startAgent spawns and tracks the per-session agent child (ADR-0017, design §2). One agent per
  // session: a second call for a live session is an idempotent no-op. A session never opened is
  // refused so a stale/mistyped id can't spawn a stray agent. A daemon with no socket path returns
  // spawned:false.
  startAgent: route({
    params: StartAgentParams,
    handle: ({ daemon }, p, session) => {
      if (!session)
        return refuseResult("startAgent", "an agent must name its session in the context");
      if (!daemon.sessionExists(session))
        return refuseResult(
          "startAgent",
          `session ${session} is not open; open it before starting its agent`,
          [{ method: "openSession", description: "open or learn the session first" }],
        );
      return ok(daemon.startAgent(session, p));
    },
  }),
  // reportUsage folds one model call's measured usage into the session cumulative and returns the
  // running total (the cost meter).
  reportUsage: route({
    params: UsageReport,
    handle: ({ daemon }, p, session) => {
      if (!session) return refuseResult("reportUsage", "a usage report must name its session");
      return ok(daemon.reportUsage(session, p));
    },
  }),
  // runCode brokers QuickJS (JS/TS) or the opt-in Podman runner (Python/C/Rust) for ctrl-r.
  // The run was precomputed BEFORE the transaction (runs are not transactional).
  runCode: route({
    read: true,
    params: RunRequest,
    handle: ({ daemon }, p) => ok(daemon.ran(runKey(p.language, p.source))),
  }),
  // Every Track, newest first, with its overall level, completeness and due cards: the home screen,
  // and the first is what `tuitor model`, `resume` and `review` re-enter with no argument.
  tracks: route({
    read: true,
    params: z.object({}),
    handle: ({ reg }) => ok(reg.tracks()),
  }),
  // A Track's skill map (`tuitor model`): its plan with levels, due cards and misconceptions.
  skillMap: route({
    read: true,
    params: z.object({ track: z.string() }),
    handle: ({ reg }, p) => ok(reg.skillMap(p.track)),
  }),
  // Learner Profile (`tuitor profile`) & Cross-Track Knowledge Overview (`tuitor knowledge`).
  learnerProfile: route({
    read: true,
    params: z.object({}),
    handle: ({ reg }) => ok(reg.learnerProfile()),
  }),
  knowledgeOverview: route({
    read: true,
    params: z.object({}),
    handle: ({ reg }) => ok(reg.knowledgeOverview()),
  }),
  savePreference: route({
    params: SavePreferenceParams,
    callers: ["renderer", "agent"],
    handle: ({ reg, daemon }, p, session) => {
      const res = reg.savePreference(p.scope, p.rule);
      if (res.ok && session) daemon.pushState(session, []);
      return res;
    },
  }),
  removePreference: route({
    params: RemovePreferenceParams,
    callers: ["renderer"],
    handle: ({ reg, daemon }, p, session) => {
      const res = reg.removePreference(p.id);
      if (res.ok && session) daemon.pushState(session, []);
      return res;
    },
  }),
  saveAnchor: route({
    params: SaveAnchorParams,
    callers: ["renderer", "agent"],
    handle: ({ reg, daemon }, p, session) => {
      const res = reg.saveAnchor(p.domain, p.summary);
      if (res.ok && session) daemon.pushState(session, []);
      return res;
    },
  }),
  removeAnchor: route({
    params: RemoveAnchorParams,
    callers: ["renderer"],
    handle: ({ reg, daemon }, p, session) => {
      const res = reg.removeAnchor(p.id);
      if (res.ok && session) daemon.pushState(session, []);
      return res;
    },
  }),
  // Forget a Track and everything under it (local-first: the learner owns deletion). A non-existent
  // Track refuses, never throws. The CLI gates this behind an explicit --yes; without it the CLI runs
  // a dry run off countTrack (the SAME counts forgetTrack deletes). The write-ahead log still has the old
  // pages with the learner's words, so it is emptied too.
  forgetTrack: route({
    params: z.object({ track: z.string() }),
    handle: ({ reg, daemon }, p) => {
      const forgotten = reg.forgetTrack(p.track);
      if (forgotten.ok) daemon.emptyWal();
      return forgotten;
    },
  }),
  countTrack: route({
    read: true,
    params: z.object({ track: z.string() }),
    handle: ({ reg }, p) => reg.countTrack(p.track),
  }),
};

type Method = keyof typeof ROUTES;

export class Dispatch {
  private readonly db: Database;
  private readonly reg: Registrar;
  readonly journal: Journal;
  private now = 0;
  // The injected randomness source for the in-flight call (ADR-0010): the sandbox seeds its
  // deterministic Date/Math.random from this, so a recorded run replays byte-identically. Falls back
  // to nowMs when the context omits a seed — still deterministic on replay.
  private seed = 0;
  // The QuickJS sandbox: runs code questions' tests and the editor's ctrl-r off the main thread
  // behind a WASM boundary. Lazily spawns its worker on first run.
  private readonly sandbox = new Sandbox();
  // The sandbox runs precomputed for the in-flight call BEFORE the transaction opened, by source.
  // Routes read them through `ran`; empty for a call that runs no code.
  private runs = new Map<string, RunResult>();
  // Per-session cumulative token/cost usage. In-memory: a session's running cost is ephemeral, and
  // the durable record is the journaled reportUsage calls. Dropped at session close.
  private readonly usage = new Map<string, SessionUsage>();
  // Where a session's Digests go. The server registers a sink when the agent subscribes and clears
  // it when that connection drops.
  private readonly sinks = new Map<string, DigestSink>();
  // Digests produced for a session whose agent is not attached — held until it subscribes, then
  // flushed in order, so a wake during the spawn-up window or a respawn gap is never lost.
  private readonly pending = new Map<string, Digest[]>();
  // The Digests a session's tutor has but did not answer yet (with tutor text or a turn). When the tutor
  // dies, they go back to the queue for the tutor that the supervisor starts: an `ask` question lives
  // only in its Digest.
  private readonly unanswered = new Map<string, Digest[]>();
  // Where a session's live-screen pushes go. No pending queue: a renderer that attaches reads the
  // Track's state from the record.
  private readonly liveSinks = new Map<string, LiveSink>();
  // One agent child per live session (ADR-0017, design §2). closeSession and shutdown KILL it.
  private readonly agents = new Map<string, AgentHandle>();
  // Sessions that explicitly opted in via `--allow-exec`. Dropped on closeSession / closeScreen.
  private readonly allowExecSessions = new Set<string>();
  // Code-enforced session allowlists of user-named local paths and URLs (Spec 20 PR 3).
  private readonly sessionAllowedPaths = new Map<string, string[]>();
  private readonly sessionAllowedUrls = new Map<string, string[]>();
  private readonly opts: DispatchOptions;
  // What a call STAGED to run only AFTER its transaction commits (F-COMMIT): the pushes, so a
  // rolled-back call pushes nothing, and the emptying of the write-ahead log, which no transaction allows.
  private afterCommit: (() => void)[] = [];

  constructor(db: Database, options: DispatchOptions = {}) {
    this.db = db;
    this.opts = options;
    // The Registrar's injected clock reads the in-flight request context, so one `nowMs` governs
    // every timestamp a call writes (ADR-0010).
    this.reg = new Registrar(db, () => this.now);
    this.journal = new Journal(db);
  }

  // Register (or replace) the Digest sink for a session — the socket front calls this when the agent
  // sends a Subscribe frame. Returns an unsubscribe handle the server runs on disconnect.
  subscribe(session: string, sink: DigestSink): () => void {
    this.sinks.set(session, sink);
    const queued = this.pending.get(session);
    if (queued && queued.length > 0) {
      this.pending.delete(session);
      for (const d of queued) sink(d);
    }
    return () => {
      if (this.sinks.get(session) !== sink) return;
      this.sinks.delete(session);
      const lost = this.unanswered.get(session) ?? [];
      this.unanswered.delete(session);
      if (this.agents.has(session) && lost.length > 0) {
        this.pending.set(session, [...lost, ...(this.pending.get(session) ?? [])]);
      }
    };
  }

  // Register (or replace) the live sink for a session — the socket front calls this on a
  // subscribe_live frame. Returns an unsubscribe handle the server runs on disconnect.
  subscribeLive(session: string, sink: LiveSink): () => void {
    this.liveSinks.set(session, sink);
    return () => {
      if (this.liveSinks.get(session) === sink) this.liveSinks.delete(session);
    };
  }

  // The single seam. Takes a raw envelope; a malformed envelope, an unknown method, or malformed params
  // each return a structured Refusal — never a throw. Every round-trip but a forget is journaled with
  // timing from the injected clock.
  //
  // Atomicity: the state mutation and the journal row that records it commit or roll back together
  // (one SQLite transaction), so a journal append failure rolls the state change back rather than
  // leaving it durable but unjournaled. A failure never throws out of `handle` into the socket
  // callback: it is surfaced as a loud internal-error response, never a Refusal.
  // Quick check used by the Unix socket server to decide whether this request needs async container
  // execution off the main event loop. Returns false for 99%+ of calls so they run synchronously.
  needsAsyncRun(raw: unknown): boolean {
    if (typeof raw !== "object" || raw === null) return false;
    const method = (raw as { method?: unknown }).method;
    if (
      method !== "runCode" &&
      method !== "tutorTurn" &&
      method !== "answer" &&
      method !== "reviewCard"
    ) {
      return false;
    }
    const parsed = DispatchRequestSchema.safeParse(raw);
    if (!parsed.success) return false;
    return this.collectRunSpecs(parsed.data).some((s) => isContainerLanguage(s.language));
  }

  // Asynchronous entry point used by the socket server when a request requires container execution.
  // Runs all containers asynchronously off the event loop (so an endless loop in one session never
  // stalls other sessions on `tuitord`), then commits the SQLite transaction synchronously via `handle`.
  async handleAsync(raw: unknown): Promise<DispatchResponse> {
    const parsed = DispatchRequestSchema.safeParse(raw);
    if (!parsed.success) return this.handle(raw);
    const req = parsed.data;
    const specs = this.collectRunSpecs(req);
    if (!specs.some((s) => isContainerLanguage(s.language))) {
      return this.handle(raw);
    }
    const precomputed = new Map<string, RunResult>();
    const env = this.opts.env ?? process.env;
    await Promise.all(
      specs.map(async (spec) => {
        if (isContainerLanguage(spec.language)) {
          const res = await runContainerAsync({
            source: spec.source,
            language: spec.language,
            seed: spec.seed,
            isTestRun: spec.isTestRun,
            sentinel: spec.sentinel,
            timeoutMs: this.opts.containerTimeoutMs,
            env,
            allowExec: spec.allowExec,
            spawnAsync: this.opts.containerSpawnAsync,
          });
          precomputed.set(spec.key, res);
        } else {
          precomputed.set(
            spec.key,
            this.sandbox.run({ source: spec.source, language: spec.language, seed: spec.seed }),
          );
        }
      }),
    );
    return this.handle(raw, precomputed);
  }

  handle(raw: unknown, precomputedRuns?: Map<string, RunResult>): DispatchResponse {
    const parsed = DispatchRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return this.bareRefusal(raw, "malformed envelope", parsed.error.message);
    }
    const req = parsed.data;
    this.now = req.context.nowMs;
    this.seed = req.context.seed ?? req.context.nowMs;

    // agentText, agentStream, and agentStatus are intercepted HERE, before the transaction and the
    // journal: transient live-screen delivery is NEVER stored in SQLite or replayed.
    if (req.method === "agentText") {
      if (req.caller === "agent") this.answered(req);
      return this.agentText(req);
    }
    if (req.method === "agentStream") {
      return this.agentStream(req);
    }
    if (req.method === "agentStatus") {
      return this.agentStatus(req);
    }

    this.afterCommit = [];

    try {
      // Sandbox/container runs happen BEFORE the transaction opens (a run can take seconds and does
      // no DB I/O, so holding the write lock across it would be pure contention).
      this.runs = precomputedRuns ?? this.precomputeRuns(req);
      const response = this.db.transaction(() => {
        const r = this.dispatch(req);
        this.record(req, r);
        return r;
      })();
      for (const run of this.afterCommit) run();
      if (
        req.caller === "agent" &&
        req.method === "tutorTurn" &&
        response.result.outcome === "ok"
      ) {
        this.answered(req);
      }
      return response;
    } catch (e) {
      // The transaction rolled back: any state change and its journal row are both gone. Surface the
      // failure as an internal error and journal it as a standalone row outside the rolled-back
      // transaction, so the failure is durably recorded without resurrecting the mutation. A
      // journal-append failure here is the one case nothing can record; we still return the error
      // rather than throw into the socket callback.
      const response = errorResponse(req, `internal error: ${(e as Error).message}`);
      try {
        this.record(req, response);
      } catch {}
      return response;
    } finally {
      this.runs = new Map();
      this.afterCommit = [];
    }
  }

  // The tutor's text, or a turn that the daemon took, answers the oldest Digest of its session. A refused
  // turn does not: the tutor tries again on the same Digest, and a crash before that sends it again.
  private answered(req: DispatchRequest): void {
    this.unanswered.get(sessionOf(req) ?? "")?.shift();
  }

  // Write the call to the journal, in its session: a forget deletes the rows with the sessions of the
  // Track. So a call is written only when its session exists after it; a forget, or a late call for a
  // forgotten Track, names no session that exists and leaves no row with the learner's words. A read
  // changes nothing and is not written either.
  private record(request: DispatchRequest, response: DispatchResponse): void {
    const session = sessionOf(request);
    if (session === null || !this.reg.sessionExists(session)) return;
    if ((ROUTES[request.method as Method] as Route<unknown> | undefined)?.read) return;
    this.journal.append({ session, recordedMs: request.context.nowMs, request, response });
  }

  private dispatch(req: DispatchRequest): DispatchResponse {
    const r = ROUTES[req.method as Method] as Route<unknown> | undefined;
    if (!r) {
      return refusalResponse(req, req.method, `unknown method ${req.method}`, [
        { method: "(known)", description: Object.keys(ROUTES).join(", ") },
      ]);
    }
    if (r.callers && !r.callers.includes(req.caller)) {
      return refusalResponse(
        req,
        req.method,
        `caller ${req.caller} may not call ${req.method}; this is a ${r.callers.join("/")}-only route`,
      );
    }
    const p = r.params.safeParse(req.params);
    if (!p.success) {
      return refusalResponse(req, req.method, malformed(p.error));
    }

    const session = sessionOf(req);
    const result = r.handle(
      {
        reg: this.reg,
        daemon: {
          ran: (key) => this.ran(key),
          runTests: (code, task) => {
            const sentinel = sentinelFor(this.seed);
            const src = testSourceFor(code, task.tests, task.language, sentinel);
            return testRunOf(this.ran(runKey(task.language, src)), task.tests.length);
          },
          enableExec: (s) => this.afterCommit.push(() => this.allowExecSessions.add(s)),
          setScope: (s, paths, urls) =>
            this.afterCommit.push(() => {
              if (paths && paths.length > 0) this.sessionAllowedPaths.set(s, paths);
              if (urls && urls.length > 0) this.sessionAllowedUrls.set(s, urls);
            }),
          addAllowedPath: (s, realPath) =>
            this.afterCommit.push(() => {
              const cur = this.sessionAllowedPaths.get(s) ?? [];
              if (!cur.includes(realPath)) this.sessionAllowedPaths.set(s, [...cur, realPath]);
            }),
          allowedPaths: (s) => this.sessionAllowedPaths.get(s) ?? [],
          allowedUrls: (s) => this.sessionAllowedUrls.get(s) ?? [],
          runnableLanguages: (s) =>
            runnableLanguagesFor(this.opts.env ?? process.env, this.allowExecSessions.has(s)),
          wake: (s, text) => this.wake(s, text),
          wakeSide: (s, question, draft) => this.wakeSide(s, question, draft),
          pushState: (s, changes) => this.pushState(s, changes),
          emptyWal: () =>
            this.afterCommit.push(() => this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);")),
          sessionExists: (s) => this.reg.sessionExists(s),
          startAgent: (s, overrides) => this.startAgent(s, overrides),
          reportUsage: (s, report) => this.reportUsage(s, report),
        },
      },
      p.data,
      session ?? "",
    );
    if (result.ok && session && req.method === "closeSession") {
      this.usage.delete(session);
      this.allowExecSessions.delete(session);
      this.sessionAllowedPaths.delete(session);
      this.sessionAllowedUrls.delete(session);
      // The session is over: KILL its agent child (ADR-0017). A clean stop is final.
      this.stopAgent(session);
    }
    return result.ok
      ? okResponse(req, result.value)
      : { ...okResponse(req, null), result: { outcome: "refusal", refusal: result.refusal } };
  }

  // Precompute the sandbox runs a call needs BEFORE the DB transaction opens, so a run never holds a
  // write lock: runCode's source, and the tests of a code question (the tutor's model answer and
  // starter when it asks one, the learner's code in a lesson or a review). A request that refuses
  // before it runs anything (malformed params, no such question) gets no run. The seed is the
  // in-flight context's, so a run is deterministic and replays byte-identically (ADR-0010); a run
  // never throws: a guest fault, limit hit or worker crash is a structured RunResult.
  private collectRunSpecs(req: DispatchRequest): {
    key: string;
    source: string;
    language: RunLanguage;
    seed: number;
    isTestRun: boolean;
    sentinel?: string;
    allowExec: boolean;
  }[] {
    const session = sessionOf(req);
    const seed = req.context.seed ?? req.context.nowMs;
    const allowExec = session !== null && this.allowExecSessions.has(session);
    const specs: {
      key: string;
      source: string;
      language: RunLanguage;
      seed: number;
      isTestRun: boolean;
      sentinel?: string;
      allowExec: boolean;
    }[] = [];
    const seen = new Set<string>();
    const add = (source: string, language: RunLanguage, isTestRun: boolean, sentinel?: string) => {
      const key = runKey(language, source);
      if (seen.has(key)) return;
      seen.add(key);
      specs.push({ key, source, language, seed, isTestRun, sentinel, allowExec });
    };
    const addTests = (code: string, task: CodeTask) => {
      const sentinel = sentinelFor(seed);
      add(testSourceFor(code, task.tests, task.language, sentinel), task.language, true, sentinel);
    };
    if (req.method === "runCode") {
      const p = RunRequest.safeParse(req.params);
      if (p.success) add(p.data.source, p.data.language, false);
    } else if (req.method === "tutorTurn") {
      const q = TutorTurnParams.safeParse(req.params).data?.question;
      if (q?.code !== undefined) {
        addTests(q.modelAnswer, q.code);
        addTests(q.code.starter, q.code);
      }
    } else if (req.method === "answer") {
      const p = AnswerParams.safeParse(req.params).data;
      if (p?.kind === "code" && p.turn !== undefined && session) {
        const task = this.reg.openQuestion(session, p.turn)?.code;
        if (task !== undefined) addTests(p.code, task);
      }
    } else if (req.method === "reviewCard") {
      const p = ReviewCardParams.safeParse(req.params).data;
      const task = p ? this.reg.turnQuestion(p.track, p.card)?.code : undefined;
      if (p?.reply.kind === "code" && task !== undefined) addTests(p.reply.code, task);
    }
    return specs;
  }

  private precomputeRuns(req: DispatchRequest): Map<string, RunResult> {
    const runs = new Map<string, RunResult>();
    const env = this.opts.env ?? process.env;
    for (const spec of this.collectRunSpecs(req)) {
      if (isContainerLanguage(spec.language)) {
        runs.set(
          spec.key,
          runContainer({
            source: spec.source,
            language: spec.language,
            seed: spec.seed,
            isTestRun: spec.isTestRun,
            sentinel: spec.sentinel,
            timeoutMs: this.opts.containerTimeoutMs,
            env,
            allowExec: spec.allowExec,
            spawn: this.opts.containerSpawn,
          }),
        );
      } else {
        runs.set(
          spec.key,
          this.sandbox.run({ source: spec.source, language: spec.language, seed: spec.seed }),
        );
      }
    }
    return runs;
  }

  private ran(source: string): RunResult {
    const run = this.runs.get(source);
    if (run === undefined) throw new Error("no sandbox run was precomputed for this source");
    return run;
  }

  // Tear down the sandbox worker (daemon shutdown). Idempotent.
  disposeSandbox(): void {
    this.sandbox.dispose();
  }

  // Wake the session's agent with the learner's words. Staged like every push (F-COMMIT); a session
  // whose agent is not attached holds the Digest until it subscribes.
  private wake(session: string, text: string): void {
    this.enqueueDigest(session, { version: DIGEST_VERSION, session, text });
  }

  private wakeSide(session: string, question: string, draft?: string): void {
    this.enqueueDigest(session, {
      version: DIGEST_VERSION,
      session,
      text: question,
      mode: "side",
      ...(draft !== undefined ? { draft } : {}),
    });
  }

  private enqueueDigest(session: string, digest: Digest): void {
    const sink = this.sinks.get(session);
    if (sink) {
      this.afterCommit.push(() => {
        this.unanswered.set(session, [...(this.unanswered.get(session) ?? []), digest]);
        sink(digest);
      });
    } else {
      this.pending.set(session, [...(this.pending.get(session) ?? []), digest]);
    }
  }

  // Push the Track's state after a tutor turn, a recorded answer or an opened step, to every live screen
  // on the Track: a second window on the course shows the new question too. Staged like every push
  // (F-COMMIT), and read only for a session that a live screen shows.
  private pushState(session: string, changes: LevelChange[]): void {
    const track = this.reg.trackOfSession(session);
    const env = this.opts.env ?? process.env;
    for (const [live, sink] of this.liveSinks) {
      if (live !== session && this.reg.trackOfSession(live) !== track) continue;
      const state = this.reg.trackState(
        live,
        runnableLanguagesFor(env, this.allowExecSessions.has(live)),
      );
      if (!state.ok) throw new Error(state.refusal.reason);
      this.afterCommit.push(() => sink({ type: "track", state: state.value, changes }));
    }
  }

  // Spawn (once) the session's agent child (ADR-0017, design §2). Idempotent: a second call for a
  // session that already has a live agent is a no-op. Returns spawned:false if the daemon was stood up
  // with no socket path — an in-memory Dispatch cannot host an agent that connects back. The
  // supervisor restarts an unexpected crash and is reaped on closeSession / shutdown.
  private startAgent(
    session: string,
    overrides?: { provider?: string; model?: string; reasoningEffort?: string },
  ): { spawned: boolean } {
    if (this.agents.has(session)) return { spawned: false };
    if (!this.opts.socketPath || this.opts.dataDir === undefined) return { spawned: false };
    const spawn = this.opts.spawn ?? spawnAgent;
    const handle = spawn({
      socketPath: this.opts.socketPath,
      dataDir: this.opts.dataDir,
      session,
      adapter: "model",
      ...(overrides?.provider ? { provider: overrides.provider } : {}),
      ...(overrides?.model ? { model: overrides.model } : {}),
      ...(overrides?.reasoningEffort ? { reasoningEffort: overrides.reasoningEffort } : {}),
      // Crash-loop give-up (F-GIVEUP): drop the dead entry (only if it is still THIS handle) so a
      // fresh startAgent respawns, log it loudly, and tell the live screen, which would otherwise sit
      // at "thinking…" forever.
      onGiveUp: (attempts: number) => {
        if (this.agents.get(session) === handle) this.agents.delete(session);
        process.stderr.write(
          `tuitor-agent (session ${session}) crashed ${attempts} times in a row; supervisor gave up — a fresh startAgent will respawn\n`,
        );
        this.liveSinks.get(session)?.({
          type: "notice",
          level: "error",
          text: "The tutor stopped unexpectedly — run `tuitor doctor` to check your setup.",
        });
      },
    });
    this.agents.set(session, handle);
    return { spawned: true };
  }

  // The connection of the session's screen dropped: stop its tutor (F-AGENTLEAK), and forget its Track
  // when it is a quick question. Nothing of a quick question is kept, also when its terminal was killed.
  closeScreen(session: string): void {
    this.stopAgent(session);
    this.allowExecSessions.delete(session);
    this.sessionAllowedPaths.delete(session);
    this.sessionAllowedUrls.delete(session);
    const track = this.reg.trackOfSession(session);
    if (track !== null && this.reg.quickTracks().includes(track)) this.forget([track]);
  }

  // Forget the quick questions of a daemon that died. No screen is open when the daemon starts.
  forgetQuickTracks(): void {
    this.forget(this.reg.quickTracks());
  }

  private forget(tracks: string[]): void {
    if (tracks.length === 0) return;
    for (const track of tracks) this.reg.forgetTrack(track);
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  }

  // KILL the session's agent child (a clean stop — the supervisor will not respawn it). Idempotent.
  // Fire-and-forget: the closeSession path must not block the response on the child's exit.
  private stopAgent(session: string): void {
    const handle = this.agents.get(session);
    if (!handle) return;
    this.agents.delete(session);
    void handle.stop();
  }

  // Reap every live agent child (daemon shutdown). Awaited so no child outlives the daemon.
  async stopAllAgents(): Promise<void> {
    const handles = [...this.agents.values()];
    this.agents.clear();
    await Promise.all(handles.map((h) => h.stop()));
  }

  // Push an agentText message to the session's live sink. A session with no live renderer drops it.
  private agentText(req: DispatchRequest): DispatchResponse {
    if (req.caller !== "agent") {
      return refusalResponse(
        req,
        "agentText",
        `caller ${req.caller} may not forward tutor text; this is an agent-only side channel`,
      );
    }
    const tp = AgentTextParams.safeParse(req.params);
    if (!tp.success) {
      return refusalResponse(req, "agentText", malformed(tp.error));
    }
    const session = sessionOf(req);
    if (session === null)
      return refusalResponse(req, "agentText", "tutor text must name its session");
    this.liveSinks.get(session)?.({ type: "text", text: tp.data.text });
    return okResponse(req, null);
  }

  // Push an ephemeral streaming delta or reset to the session's live sink. Never journaled.
  private agentStream(req: DispatchRequest): DispatchResponse {
    if (req.caller !== "agent") {
      return refusalResponse(
        req,
        "agentStream",
        `caller ${req.caller} may not stream tutor text; this is an agent-only side channel`,
      );
    }
    const sp = AgentStreamParams.safeParse(req.params);
    if (!sp.success) return refusalResponse(req, "agentStream", malformed(sp.error));
    const session = sessionOf(req);
    if (session === null)
      return refusalResponse(req, "agentStream", "stream push must name its session");
    if ("reset" in sp.data) {
      this.liveSinks.get(session)?.({ type: "stream_reset", streamId: sp.data.streamId });
    } else {
      this.liveSinks.get(session)?.({
        type: "stream_delta",
        streamId: sp.data.streamId,
        channel: sp.data.channel,
        delta: sp.data.delta,
      });
    }
    return okResponse(req, null);
  }

  // Push an ephemeral tool/phase status label to the session's live sink. Never journaled.
  private agentStatus(req: DispatchRequest): DispatchResponse {
    if (req.caller !== "agent") {
      return refusalResponse(
        req,
        "agentStatus",
        `caller ${req.caller} may not push status; this is an agent-only side channel`,
      );
    }
    const sp = AgentStatusParams.safeParse(req.params);
    if (!sp.success) return refusalResponse(req, "agentStatus", malformed(sp.error));
    const session = sessionOf(req);
    if (session === null)
      return refusalResponse(req, "agentStatus", "status push must name its session");
    this.liveSinks.get(session)?.({ type: "tool_status", label: sp.data.label });
    return okResponse(req, null);
  }

  // Fold one model call's usage into the session cumulative and return the running total. costUsd
  // accumulates only across reports that carried a cost — an all-token-no-cost session keeps costUsd
  // undefined rather than a fabricated $0. The running total goes to the live screen's status bar as a
  // `usage` op, straight to the sink (not journaled; the journaled reportUsage stays the source).
  private reportUsage(session: string, report: UsageReport): SessionUsage {
    const prev = this.usage.get(session);
    const inputTokens = (prev?.inputTokens ?? 0) + report.inputTokens;
    const outputTokens = (prev?.outputTokens ?? 0) + report.outputTokens;
    const costUsd =
      report.costUsd !== undefined ? (prev?.costUsd ?? 0) + report.costUsd : prev?.costUsd;
    const next: SessionUsage = {
      version: 1,
      session,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd,
    };
    this.usage.set(session, next);
    this.liveSinks.get(session)?.({
      type: "usage",
      totalTokens: next.totalTokens,
      ...(next.costUsd !== undefined ? { costUsd: next.costUsd } : {}),
    });
    return next;
  }

  // A malformed envelope never became a valid Dispatch call, so it is not journaled: the Journal
  // records round-trips whose requests re-parse for verification replay.
  private bareRefusal(raw: unknown, refused: string, reason: string): DispatchResponse {
    const callId =
      raw && typeof raw === "object" && "callId" in raw && typeof raw.callId === "string"
        ? raw.callId
        : "";
    return {
      protocolVersion: PROTOCOL_VERSION,
      callId,
      elapsedMs: 0,
      result: { outcome: "refusal", refusal: { refused, reason, permitted: [] } },
    };
  }
}

// The calling session, from the injected context — the journal partition key.
function sessionOf(req: DispatchRequest): string | null {
  return req.context.session ?? null;
}

// `value` is coerced from undefined to null so it survives the journal's JSON round-trip: JSON drops
// undefined keys, and a missing `value` would fail re-parse on read.
function okResponse(req: DispatchRequest, value: unknown): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: req.callId,
    elapsedMs: 0,
    result: { outcome: "ok", value: value ?? null },
  };
}

function malformed({ issues }: z.ZodError): string {
  return `malformed params: ${issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
}

function refusalResponse(
  req: DispatchRequest,
  refused: string,
  reason: string,
  permitted: Refusal["permitted"] = [],
): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: req.callId,
    elapsedMs: 0,
    result: { outcome: "refusal", refusal: { refused, reason, permitted } },
  };
}

// An internal error: a real failure on the call path, distinct from a pedagogical Refusal. It
// carries no permitted alternatives, so a caller can never mistake a lost write for the teaching
// rules saying no.
function runKey(language: RunLanguage, source: string): string {
  return `${language}\0${source}`;
}

function errorResponse(req: DispatchRequest, message: string): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: req.callId,
    elapsedMs: 0,
    result: { outcome: "error", error: { message } },
  };
}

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
  ReviewCardParams,
  RunRequest,
  type RunResult,
  SaveDraftParams,
  SessionPosture,
  type SessionUsage,
  ShowStepParams,
  type TrackState,
  TutorTurnParams,
  UsageReport,
} from "@tuitor/schemas";
import { z } from "zod";
import { type AgentHandle, type AgentSpawnConfig, spawnAgent } from "./agent-supervisor";
import { Journal } from "./journal";
import { Registrar, type Result } from "./registrar";
import { Sandbox } from "./sandbox";
import { type RunTests, testRunOf, testSource } from "./turn-rules";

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

const KNOWN_CALLERS: ReadonlySet<Caller> = new Set(["renderer", "agent", "mcp"]);

// How many due cards one `tuitor review` sitting takes at most.
const REVIEW_SIZE = 20;

// The daemon-instance services a route reaches beyond the Registrar: the sandbox runs precomputed
// for the call, the wake of the session's agent, the agent-child lifecycle and the cost meter. Every
// closure binds the live Dispatch, so a route acts on the one authoritative copy.
type DaemonCtx = {
  // The sandbox run of `source` precomputed BEFORE the transaction (sandbox runs are not
  // transactional). A source that was not precomputed is a programming error: it throws.
  ran: (source: string) => RunResult;
  // Run code against a code question's tests, on the precomputed runs.
  runTests: RunTests;
  // Wake the session's agent with the learner's words (staged; flushed after commit).
  wake: (session: string, text: string) => void;
  // Has this session been opened? startAgent refuses against a non-session so a stale/mistyped id
  // cannot spawn a stray child.
  sessionExists: (session: string) => boolean;
  // Spawn (once) the session's agent child; idempotent — a live agent is a no-op.
  startAgent: (session: string, adapter: "model" | "scripted") => { spawned: boolean };
  // Fold one model call's usage into the session cumulative (reportUsage); read the cumulative for
  // the status bar (sessionUsage).
  reportUsage: (session: string, report: UsageReport) => SessionUsage;
  sessionUsage: (session: string) => SessionUsage;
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
// daemon spawns the tuitor-agent child for it. `adapter` defaults to "model" (the real agent); tests
// pass "scripted" for a zero-token driver.
const StartAgentParams = z.object({ adapter: z.enum(["model", "scripted"]).default("model") });

// agentText params: the agent forwards a message from the tutor that is not a turn (the answer in an
// `ask` session, or why a turn failed). The daemon pushes it straight to the session's live sink as a
// `text` op: never journaled, never stored. Agent-caller only.
const AgentTextParams = z.object({ text: z.string() });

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
    }),
    handle: ({ reg }, p) => {
      const existed = reg.trackExists(p.track);
      if (!existed) reg.openTrack(p.track, p.topic);
      reg.openSession(p.session, p.track, p.posture);
      if (p.targetLevel !== undefined) reg.setTargetLevel(p.track, p.targetLevel);
      return ok({ track: p.track, session: p.session, reopened: existed });
    },
  }),
  // A new Session on an existing Track: `tuitor resume`, home, `tuitor model` and `tuitor review`.
  openSession: route({
    params: z.object({ id: z.string(), track: z.string() }),
    handle: ({ reg }, p) => {
      if (!reg.trackExists(p.track))
        return refuseResult("openSession", `track ${p.track} does not exist`);
      reg.openSession(p.id, p.track);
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
    params: z.object({}),
    handle: ({ reg }, _p, session) => {
      if (!session) return refuseResult("trackState", "trackState must name its session");
      return reg.trackState(session);
    },
  }),
  // tutorTurn: the model's whole turn. The Registrar checks it against the teaching rules (a Refusal
  // carries the reason back to the model) and records it; the new state and what the turn changed on
  // the skill map are pushed to the live screen (liveOpFor).
  tutorTurn: route({
    params: TutorTurnParams,
    callers: ["agent"],
    handle: ({ reg, daemon }, p, session) => {
      if (!session) return refuseResult("tutorTurn", "a tutor turn must name its session");
      const recorded = reg.recordTutorTurn(session, p, daemon.runTests);
      if (!recorded.ok) return recorded;
      const state = reg.trackState(session);
      if (!state.ok) return state;
      return ok({ state: state.value, changes: recorded.value.changes });
    },
  }),
  // answer: the learner's action in the loop. In an `ask` sitting it is a plain message to the tutor;
  // in a lesson it is the reply to the open question (graded here when it picks a multiple-choice
  // option). Either way it wakes the tutor at once. A recorded reply pushes the new state to the screen
  // (the verdict of a multiple-choice reply shows at once); `recorded: false` means nothing was stored
  // (no question open, or the tutor already owes a turn) and the call only woke the tutor.
  answer: route({
    params: AnswerParams,
    callers: ["renderer"],
    handle: ({ reg, daemon }, p, session) => {
      if (!session) return refuseResult("answer", "an answer must name its session");
      const text = p.kind === "text" ? p.text : p.kind === "code" ? p.code : "just tell me";
      const before = reg.trackState(session);
      if (!before.ok) return before;
      const recorded =
        before.value.posture === "answer"
          ? ok({ recorded: false as const })
          : reg.recordReply(session, p, daemon.runTests);
      if (!recorded.ok) return recorded;
      daemon.wake(session, text);
      if (!recorded.value.recorded) return recorded;
      const state = reg.trackState(session);
      if (!state.ok) return state;
      return ok({ ...recorded.value, state: state.value });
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
    handle: ({ reg }, p, session) => {
      if (!session) return refuseResult("showStep", "a step must name its session");
      const shown = reg.showStep(session, p);
      if (!shown.ok) return shown;
      const state = reg.trackState(session);
      if (!state.ok) return state;
      return ok({ state: state.value });
    },
  }),
  // dueCards: the cards due now across every Track (`tuitor review`).
  dueCards: route({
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
      return ok(daemon.startAgent(session, p.adapter));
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
  // sessionUsage is the read side of the cost meter — the cumulative the status bar shows.
  sessionUsage: route({
    params: z.object({}),
    handle: ({ daemon }, _p, session) => {
      if (!session) return refuseResult("sessionUsage", "a usage read must name its session");
      return ok(daemon.sessionUsage(session));
    },
  }),
  // runCode brokers the QuickJS sandbox for the code editor's ctrl-r. The run was precomputed BEFORE
  // the transaction (sandbox runs are not transactional).
  runCode: route({
    params: RunRequest,
    handle: ({ daemon }, p) => ok(daemon.ran(p.source)),
  }),
  // Every Track, newest first, with its overall level, completeness and due cards: the home screen,
  // and the first is what `tuitor model`, `resume` and `review` re-enter with no argument.
  tracks: route({
    params: z.object({}),
    handle: ({ reg }) => ok(reg.tracks()),
  }),
  // A Track's skill map (`tuitor model`): its plan with levels, due cards and misconceptions.
  skillMap: route({
    params: z.object({ track: z.string() }),
    handle: ({ reg }, p) => ok(reg.skillMap(p.track)),
  }),
  // Forget a Track and everything under it (local-first: the learner owns deletion). A non-existent
  // Track refuses, never throws. The CLI gates this behind an explicit --yes; without it the CLI runs
  // a dry run off countTrack (the SAME counts forgetTrack deletes).
  forgetTrack: route({
    params: z.object({ track: z.string() }),
    handle: ({ reg }, p) => reg.forgetTrack(p.track),
  }),
  countTrack: route({
    params: z.object({ track: z.string() }),
    handle: ({ reg }, p) => reg.countTrack(p.track),
  }),
};

type Method = keyof typeof ROUTES;

// The live op a committed route pushes to the session's live screen: the new Track state after a
// tutor turn, a recorded answer or an opened step.
function liveOpFor(method: string, value: unknown): LiveOp | undefined {
  if (method !== "tutorTurn" && method !== "answer" && method !== "showStep") return undefined;
  const t = value as { state?: TrackState; changes?: LevelChange[] };
  if (t.state === undefined) return undefined;
  return { type: "track", state: t.state, changes: t.changes ?? [] };
}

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
  // Where a session's live-screen pushes go. No pending queue: a renderer that attaches reads the
  // Track's state from the record.
  private readonly liveSinks = new Map<string, LiveSink>();
  // One agent child per live session (ADR-0017, design §2). closeSession and shutdown KILL it.
  private readonly agents = new Map<string, AgentHandle>();
  private readonly opts: DispatchOptions;
  // Pushes STAGED during a call and flushed only AFTER the transaction commits (F-COMMIT), so a
  // rolled-back call pushes nothing.
  private pendingPushes: (() => void)[] = [];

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
      if (this.sinks.get(session) === sink) this.sinks.delete(session);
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

  // The single seam. Takes a raw envelope; a malformed envelope, an unknown caller, an unknown
  // method, or malformed params each return a structured Refusal — never a throw. Every round-trip is
  // journaled with timing from the injected clock.
  //
  // Atomicity: the state mutation and the journal row that records it commit or roll back together
  // (one SQLite transaction), so a journal append failure rolls the state change back rather than
  // leaving it durable but unjournaled. A failure never throws out of `handle` into the socket
  // callback: it is surfaced as a loud internal-error response, never a Refusal.
  handle(raw: unknown): DispatchResponse {
    const parsed = DispatchRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return this.bareRefusal(raw, "malformed envelope", parsed.error.message);
    }
    const req = parsed.data;
    this.now = req.context.nowMs;
    this.seed = req.context.seed ?? req.context.nowMs;

    // agentText is intercepted HERE, before the transaction and the journal: tutor text that is not a
    // turn is transient, pushed straight to the live sink and never stored or replayed.
    if (req.method === "agentText") return this.agentText(req);

    // Sandbox runs happen BEFORE the transaction opens (a run can block for up to the cycle budget
    // and does no DB I/O, so holding the write lock across it would be pure contention).
    this.runs = this.precomputeRuns(req);
    this.pendingPushes = [];

    try {
      const response = this.db.transaction(() => {
        const r = this.dispatch(req);
        this.journal.append({
          session: sessionOf(req),
          recordedMs: req.context.nowMs,
          request: req,
          response: r,
        });
        return r;
      })();
      this.flushPushes();
      return response;
    } catch (e) {
      // The transaction rolled back: any state change and its journal row are both gone. Surface the
      // failure as an internal error and journal it as a standalone row outside the rolled-back
      // transaction, so the failure is durably recorded without resurrecting the mutation. A
      // journal-append failure here is the one case nothing can record; we still return the error
      // rather than throw into the socket callback.
      const response = errorResponse(req, `internal error: ${(e as Error).message}`);
      try {
        this.journal.append({
          session: sessionOf(req),
          recordedMs: req.context.nowMs,
          request: req,
          response,
        });
      } catch {}
      return response;
    } finally {
      this.runs = new Map();
      this.pendingPushes = [];
    }
  }

  // Deliver every push staged during the just-committed call (F-COMMIT), in stage order.
  private flushPushes(): void {
    const staged = this.pendingPushes;
    this.pendingPushes = [];
    for (const push of staged) push();
  }

  private dispatch(req: DispatchRequest): DispatchResponse {
    if (!KNOWN_CALLERS.has(req.caller)) {
      return refusalResponse(req, "unknown caller", `caller ${req.caller} is not recognized`);
    }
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
    // A handler may throw two distinct kinds of failure, and they must not be conflated. A ZodError
    // is malformed inner content — a content-validation "no", correctly a Refusal. Anything else (a
    // bun:sqlite write error, a corrupt stored record, a programming bug) is an internal error, NOT
    // pedagogy: it must be loud, journaled, and never mistaken for the teaching rules saying no. Its
    // throw rolls back the enclosing handle() transaction.
    let result: Result<unknown>;
    try {
      result = r.handle(
        {
          reg: this.reg,
          daemon: {
            ran: (source) => this.ran(source),
            runTests: (code, task) =>
              testRunOf(this.ran(testSource(code, task.tests)), task.tests.length),
            wake: (s, text) => this.wake(s, text),
            sessionExists: (s) => this.reg.sessionExists(s),
            startAgent: (s, adapter) => this.startAgent(s, adapter),
            reportUsage: (s, report) => this.reportUsage(s, report),
            sessionUsage: (s) => this.sessionUsage(s),
          },
        },
        p.data,
        session ?? "",
      );
    } catch (e) {
      if (e instanceof z.ZodError) {
        return refusalResponse(req, req.method, `rejected: ${e.message}`);
      }
      throw e;
    }
    if (result.ok && session) {
      if (req.method === "closeSession") {
        this.usage.delete(session);
        // The session is over: KILL its agent child (ADR-0017). A clean stop is final.
        this.stopAgent(session);
      }
      const op = liveOpFor(req.method, result.value);
      const sink = this.liveSinks.get(session);
      if (op && sink) this.pendingPushes.push(() => sink(op));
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
  private precomputeRuns(req: DispatchRequest): Map<string, RunResult> {
    const session = sessionOf(req);
    const runs = new Map<string, RunResult>();
    const run = (source: string, language: "js" | "ts") => {
      runs.set(source, this.sandbox.run({ source, language, seed: this.seed }));
    };
    const runTests = (code: string, task: CodeTask) =>
      run(testSource(code, task.tests), task.language);
    if (req.method === "runCode") {
      const p = RunRequest.safeParse(req.params);
      if (p.success) run(p.data.source, p.data.language);
    } else if (req.method === "tutorTurn") {
      const q = TutorTurnParams.safeParse(req.params).data?.question;
      if (q?.code !== undefined) {
        runTests(q.modelAnswer, q.code);
        runTests(q.code.starter, q.code);
      }
    } else if (req.method === "answer") {
      const p = AnswerParams.safeParse(req.params).data;
      const task = p?.kind === "code" && session ? this.reg.openQuestion(session)?.code : undefined;
      if (p?.kind === "code" && task !== undefined) runTests(p.code, task);
    } else if (req.method === "reviewCard") {
      const p = ReviewCardParams.safeParse(req.params).data;
      const task = p ? this.reg.turnQuestion(p.track, p.card)?.code : undefined;
      if (p?.reply.kind === "code" && task !== undefined) runTests(p.reply.code, task);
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
    const digest: Digest = { version: DIGEST_VERSION, session, text };
    const sink = this.sinks.get(session);
    if (sink) {
      this.pendingPushes.push(() => sink(digest));
    } else {
      this.pending.set(session, [...(this.pending.get(session) ?? []), digest]);
    }
  }

  // Spawn (once) the session's agent child (ADR-0017, design §2). Idempotent: a second call for a
  // session that already has a live agent is a no-op. Returns spawned:false if the daemon was stood up
  // with no socket path — an in-memory Dispatch cannot host an agent that connects back. The
  // supervisor restarts an unexpected crash and is reaped on closeSession / shutdown.
  private startAgent(session: string, adapter: "model" | "scripted"): { spawned: boolean } {
    if (this.agents.has(session)) return { spawned: false };
    if (!this.opts.socketPath || this.opts.dataDir === undefined) return { spawned: false };
    const spawn = this.opts.spawn ?? spawnAgent;
    const handle = spawn({
      socketPath: this.opts.socketPath,
      dataDir: this.opts.dataDir,
      session,
      adapter,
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

  // KILL the session's agent child (a clean stop — the supervisor will not respawn it). Idempotent.
  // Fire-and-forget: the closeSession path must not block the response on the child's exit. Public so
  // the socket front reaps the agent when a live renderer's subscription drops (F-AGENTLEAK).
  stopAgent(session: string): void {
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
    return okResponse(req, { traced: true });
  }

  // Fold one model call's usage into the session cumulative and return the running total. costUsd
  // accumulates only across reports that carried a cost — an all-token-no-cost session keeps costUsd
  // undefined rather than a fabricated $0. The running total is mirrored to the live screen's
  // thinking line as a `usage` op, straight to the sink (not journaled; the journaled reportUsage stays
  // the source).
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

  // The session's running usage, or a zeroed cumulative if none reported yet.
  sessionUsage(session: string): SessionUsage {
    return (
      this.usage.get(session) ?? {
        version: 1,
        session,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: undefined,
      }
    );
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
function errorResponse(req: DispatchRequest, message: string): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: req.callId,
    elapsedMs: 0,
    result: { outcome: "error", error: { message } },
  };
}

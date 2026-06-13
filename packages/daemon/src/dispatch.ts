import type { Database } from "bun:sqlite";
import {
  ArtifactRef,
  type Caller,
  type Digest,
  type DispatchContext,
  type DispatchRequest,
  DispatchRequest as DispatchRequestSchema,
  type DispatchResponse,
  Event,
  GRADER_FORMATS,
  GraderType,
  HintLadder,
  type Item,
  ItemBody,
  Item as ItemSchema,
  MountArtifact,
  Placement,
  PROTOCOL_VERSION,
  type Provenance,
  RECAP_WANT,
  type Refusal,
  ScenePatch,
  Signal,
  TaintCause,
} from "@tuitor/schemas";
import { z } from "zod";
import { Canvas } from "./canvas";
import { Conductor } from "./conductor";
import { EventDigest } from "./eventdigest";
import { Journal } from "./journal";
import { type ItemProposal, Registrar, type Result } from "./registrar";
import { Sessions } from "./sessions";

// A Digest sink: where the EventDigest's wake-up Digests go. The server registers one per
// subscribed session (the socket that sent a Subscribe frame). A session with no subscriber
// — every review session, and any session before its agent attaches — has no sink, and its
// Digests are dropped, which is correct (doc 6 §8 decision 5). The sink is push-only; the
// daemon never blocks on it.
export type DigestSink = (digest: Digest) => void;

// Dispatch (CONTEXT; doc 6 §3, §7): the single typed front door. Every client call rides a
// DispatchRequest envelope and gets a DispatchResponse back. Dispatch validates the
// envelope and the method params against @tuitor/schemas, enforces Taint before any tier
// logic, routes to the Registrar (and to the Canvas/Grader/Conductor as they land), and
// writes the Journal. Invalid or unknown calls produce Refusals, never throws (a Refusal is
// a correct, structured return value carrying permitted alternatives).
//
// The clock and any randomness are injected through the request context (ADR-0010): no
// ambient Date.now or Math.random anywhere on the call path, so recorded sessions replay
// byte-identically. The Registrar's own clock is wired to read the in-flight context, so a
// single injected `nowMs` drives every timestamp a call writes.

const KNOWN_CALLERS: ReadonlySet<Caller> = new Set(["renderer", "agent", "conductor", "mcp"]);

// A route binds a method name to its param schema and a handler over the Registrar. A
// route may declare a memory-out taint extractor (ADR-0020), so Dispatch propagates taint
// with zero caller cooperation — if any record the session read was born tainted, the
// reading session is tainted. Two flavors:
//   `taintRecords(value)` — pull provenance straight off the returned text-bearing records
//     (the response IS the Items, e.g. itemState/dueReviews).
//   `taintConsumed(ctx, value, session)` — the response carries only ids or a count, but the
//     session actually consumed text-bearing Items the Conductor/Sessions loaded (a review
//     queue, a recap, a mounted Item, an exit ticket). The extractor looks the provenance up
//     by id through the Registrar, so the propagation covers what the session consumed, not
//     just what the response literally carries (finding).
type RouteCtx = { reg: Registrar; canvas: Canvas; conductor: Conductor; sessions: Sessions };
type Route<P> = {
  params: z.ZodType<P>;
  handle: (ctx: RouteCtx, p: P, session: string) => Result<unknown>;
  taintRecords?: (value: unknown) => Provenance[];
  taintConsumed?: (ctx: RouteCtx, value: unknown, session: string) => Provenance[];
  // The session the loaded records were consumed INTO — the taint subject — when it is not the
  // request's context session. A cold resume opens a fresh Session inside the handler and seeds
  // it with the recap, so the recap's taint must land on that new Session, not the (sessionless)
  // resume request. Defaults to the context session.
  taintSubject?: (value: unknown) => string | null;
};

function route<P>(r: Route<P>): Route<P> {
  return r;
}

// Common param shapes. `session` rides every request that touches session state; it is the
// taint subject. The Registrar methods that return nothing meaningful are wrapped to a
// uniform `Result<unknown>` so the router stays one shape.
const ok = <T>(value: T): Result<T> => ({ ok: true, value });

// ItemProposal params (the propose route). The text-bearing fields validate against the
// same schemas the Registrar stores under, so malformed content refuses at the seam rather
// than relying on the Registrar's internal parse.
const ItemProposalSchema = z
  .object({
    id: z.string(),
    graderType: GraderType,
    prompt: z.string(),
    body: ItemBody,
    hints: HintLadder,
    artifactRef: ArtifactRef,
    conceptLinks: z.array(z.string()),
    activityId: z.string(),
  })
  .refine(
    // graderType binds body.format (plans/11 §4): refuse an incoherent pairing at the seam,
    // matching the Item schema's binding so propose() never sees one.
    (p) => GRADER_FORMATS[p.graderType].includes(p.body.format),
    { path: ["body", "format"], message: "graderType does not admit this body format" },
  ) satisfies z.ZodType<ItemProposal>;

// taintSession params (the one Dispatch-level, non-Registrar method). The cause is the
// versioned TaintCause carried into the Journal.
const TaintParams = z.object({ session: z.string(), cause: TaintCause });

// emitEvent params: one raw UI event into the session's EventDigest (doc 6 §4). Lives at
// Dispatch, not the Registrar, because it drives the per-session EventDigest and the Digest
// push — daemon-instance state, not learner memory. The renderer emits these; the daemon
// coalesces and pushes any produced Digests to the session's subscriber.
const EmitEventParams = z.object({ event: Event });

const provenanceOfItems = (value: unknown): Provenance[] =>
  Array.isArray(value)
    ? value.map((i) => (i as Item).provenance)
    : value
      ? [(value as Item).provenance]
      : [];

// Provenance of Items named by id, looked up through the Registrar. The Conductor and the
// resume recap return ids (or counts), not full Items, but the session has loaded the text
// those ids name; this resolves their birth provenance so taint propagates (finding). Unknown
// ids resolve to nothing.
const provenanceOfIds = (reg: Registrar, ids: string[]): Provenance[] =>
  ids.map((id) => reg.provenanceOf(id)).filter((p): p is Provenance => p !== undefined);

const ROUTES = {
  openTrack: route({
    params: z.object({ id: z.string(), topic: z.string(), session: z.string() }),
    handle: ({ reg }, p) => ok(reg.openTrack(p.id, p.topic, p.session, false)),
  }),
  // `tuitor learn "<topic>"`: create the Track if absent, else reopen it (doc 7 §1 — learn
  // creates-or-reopens), then open the fresh Session this sitting runs in. Reopening an existing
  // Track is not a new Track: the Concept subgraph, Syllabus, and Items persist; only a new
  // Session is born. The CLI mints both ids so they are stable for the Journal.
  learnTrack: route({
    params: z.object({
      track: z.string(),
      topic: z.string(),
      session: z.string(),
    }),
    handle: ({ reg }, p) => {
      const existed = reg.trackExists(p.track);
      if (!existed) reg.openTrack(p.track, p.topic, p.session, false);
      reg.openSession(p.session, p.track, false);
      return ok({ track: p.track, session: p.session, reopened: existed });
    },
  }),
  // Bare `tuitor`: resume a Track. The daemon decides warm vs cold against the injected clock
  // and the warm window, opening a fresh Session itself on the cold path. The CLI supplies the
  // candidate new-session id (used only if cold).
  resumeTrack: route({
    params: z.object({ track: z.string(), newSession: z.string() }),
    handle: ({ sessions }, p) => sessions.resume(p.track, p.newSession),
    // A cold resume seeds the fresh Session with a recap composed from due + recent Items
    // (ADR-0020 names "cold-resume seeds" as a tainting load). The plan carries the recap Item
    // ids; resolve their provenance so a poisoned Track's recap taints the resuming session.
    // A warm restore carries only mount handles (no Item text), so it taints nothing here.
    taintConsumed: ({ reg }, value) => {
      const plan = value as { mode?: string; recapItems?: string[] };
      return plan?.mode === "cold" ? provenanceOfIds(reg, plan.recapItems ?? []) : [];
    },
    // The resume request carries no session (the cold path opens one inside the handler); the
    // recap's taint must land on that freshly-opened Session the plan names.
    taintSubject: (value) => {
      const plan = value as { mode?: string; session?: string };
      return plan?.mode === "cold" ? (plan.session ?? null) : null;
    },
  }),
  openSession: route({
    params: z.object({ id: z.string(), track: z.string() }),
    handle: ({ reg }, p) => ok(reg.openSession(p.id, p.track, false)),
  }),
  closeSession: route({
    params: z.object({ session: z.string() }),
    handle: ({ reg }, p) => ok(reg.closeSession(p.session)),
  }),
  openActivity: route({
    params: z.object({
      id: z.string(),
      session: z.string(),
      kind: z.string(),
      episode: z.string().optional(),
    }),
    handle: ({ reg }, p) => ok(reg.openActivity(p.id, p.session, p.kind, p.episode)),
  }),
  closeActivity: route({
    params: z.object({ id: z.string() }),
    handle: ({ reg }, p) => ok(reg.closeActivity(p.id)),
  }),
  upsertConcept: route({
    params: z.object({
      id: z.string(),
      label: z.string(),
      track: z.string(),
      prereqs: z.array(z.string()),
      session: z.string(),
    }),
    handle: ({ reg }, p) => reg.upsertConcept(p.id, p.label, p.track, p.prereqs, p.session, false),
  }),
  propose: route({
    params: z.object({ proposal: ItemProposalSchema, session: z.string() }),
    handle: ({ reg }, p) => reg.propose(p.proposal, p.session, false),
  }),
  // The direct ratify call carries the full edited Item (doc 6 §1: ratify(item, edits?)).
  // This is the only path an `edited` verdict travels — the item_ratified Signal carries
  // just a diff and so steers here (finding). An `edited` verdict without an edited Item is
  // refused rather than silently keeping the stale body.
  ratify: route({
    params: z.object({
      item: z.string(),
      verdict: z.enum(["kept", "edited", "dropped"]),
      edited: ItemSchema.optional(),
    }),
    handle: ({ reg }, p) => {
      if (p.verdict === "edited" && !p.edited) {
        return refuseResult(
          "ratify",
          "an edited verdict requires the full edited Item; none was supplied",
          [{ method: "ratify", description: "supply the edited Item, or use the kept verdict" }],
        );
      }
      return reg.ratify(p.item, p.verdict, p.edited);
    },
  }),
  schedule: route({
    params: z.object({ item: z.string() }),
    handle: ({ reg }, p) => reg.schedule(p.item),
  }),
  record: route({
    params: z.object({ signal: Signal, session: z.string() }),
    handle: ({ reg }, p) => reg.record(p.signal, p.session),
  }),
  mayReveal: route({
    params: z.object({ item: z.string() }),
    handle: ({ reg }, p) => reg.mayReveal(p.item),
  }),
  nextHintLevel: route({
    params: z.object({ item: z.string() }),
    handle: ({ reg }, p) => reg.nextHintLevel(p.item),
  }),
  proposeSyllabus: route({
    params: z.object({ track: z.string(), concepts: z.array(z.string()), session: z.string() }),
    handle: ({ reg }, p) => ok(reg.proposeSyllabus(p.track, p.concepts, p.session, false)),
  }),
  ratifySyllabus: route({
    params: z.object({ track: z.string(), approved: z.array(z.string()) }),
    handle: ({ reg }, p) => ok(reg.ratifySyllabus(p.track, p.approved)),
  }),
  progressSyllabus: route({
    params: z.object({ track: z.string(), concept: z.string(), status: z.string() }),
    handle: ({ reg }, p) => ok(reg.progressSyllabus(p.track, p.concept, p.status)),
  }),
  mintMisconception: route({
    params: z.object({
      track: z.string(),
      label: z.string(),
      description: z.string(),
      session: z.string(),
    }),
    handle: ({ reg }, p) =>
      ok(reg.mintMisconception(p.track, p.label, p.description, p.session, false)),
  }),
  // Reads that return text-bearing records carry the memory-out taint seam (ADR-0020):
  // loading a tainted-origin Item taints the reading session before any tier logic runs.
  itemState: route({
    params: z.object({ item: z.string() }),
    handle: ({ reg }, p) => ok(reg.itemState(p.item) ?? null),
    taintRecords: provenanceOfItems,
  }),
  dueReviews: route({
    params: z.object({ nowMs: z.number().int().nonnegative().optional() }),
    handle: ({ reg }, p) => ok(reg.dueReviews(p.nowMs)),
    taintRecords: provenanceOfItems,
  }),
  pendingProposals: route({
    params: z.object({ activityId: z.string() }),
    handle: ({ reg }, p) => ok(reg.pendingProposals(p.activityId)),
    taintRecords: provenanceOfItems,
  }),
  mastery: route({
    params: z.object({ concept: z.string(), nowMs: z.number().int().nonnegative().optional() }),
    handle: ({ reg }, p) => ok(reg.mastery(p.concept, p.nowMs)),
  }),
  // --- Canvas (doc 6 §2). The single mount door over the Artifact union. The taint check is
  // a *precondition of mount*, evaluated here before the Canvas ever sees the artifact
  // (CONTEXT: "Taint is checked at Dispatch, before any Tier logic runs"): a tainted session
  // runs no unreviewed code, so a fresh Generated Component is Refused. v0.1 ships only
  // Prefabs and Scenes, which a tainted session may always mount (same exposure as data) —
  // but the check exists and is tested against a generated-component artifact kind.
  mount: route({
    params: z.object({
      handle: z.string(),
      artifact: MountArtifact,
      placement: Placement.default("flow"),
    }),
    handle: ({ reg, canvas }, p, session) => {
      if (p.artifact.kind === "generated_component" && reg.sessionTainted(session)) {
        return refuseResult(
          "mount",
          "tainted sessions run no unreviewed code (ADR-0019); a fresh Generated Component requires user review before mount",
          [
            { method: "mount", description: "mount a Scene or blessed Prefab instead" },
            { method: "mount", description: "the user must review the component's source first" },
          ],
        );
      }
      return canvas.mount(session, p.handle, p.artifact, p.placement);
    },
  }),
  patch: route({
    params: z.object({ handle: z.string(), patch: ScenePatch }),
    handle: ({ canvas }, p, session) => canvas.patch(session, p.handle, p.patch),
  }),
  unmount: route({
    params: z.object({ handle: z.string() }),
    handle: ({ canvas }, p, session) => canvas.unmount(session, p.handle),
  }),
  snapshot: route({
    params: z.object({}),
    handle: ({ canvas }, _p, session) => canvas.snapshot(session),
  }),
  // --- Conductor (doc 6 §8). The offline review driver: no agent process is involved, the
  // renderer drives it through these four calls. `startReview` builds the interleaved due
  // queue, `next` mounts the next Item via the Canvas, `submit` grades it (or queues a judged
  // Item), `finish` composes the exit ticket and closes the session.
  startReview: route({
    params: z.object({}),
    handle: ({ conductor }, _p, session) => conductor.startReview(session),
    // ADR-0020 names "review judging" as a tainting load. startReview returns only a count, but
    // the session has consumed the full due queue the Conductor armed — taint from its Items.
    taintConsumed: ({ conductor }, _value, session) => conductor.queueProvenance(session),
  }),
  // The cold-resume recap quiz (ADR-0013): the same review driver, seeded from the recap queue
  // (due + recent) instead of the full due queue. `next`/`submit`/`finish` drive it identically.
  // An empty recap (no eligible Items) starts a clean empty review — `next` returns done at once.
  // The recap is Track-scoped to the resuming Session's Track (CONTEXT: cold resume re-enters a
  // Track), so a multi-Track learner's recap never leaks Items from another Track. The cross-
  // Track Review session is the separate `startReview` entry, which stays unscoped.
  startRecap: route({
    params: z.object({ want: z.number().int().nonnegative().default(RECAP_WANT) }),
    handle: ({ reg, conductor }, p, session) =>
      conductor.startReview(
        session,
        conductor.recapQueue(p.want, reg.trackOfSession(session) ?? undefined),
      ),
    // The cold-resume recap seeds the session with text-bearing Items (ADR-0020). Taint from
    // the armed recap queue, not the count startReview returns.
    taintConsumed: ({ conductor }, _value, session) => conductor.queueProvenance(session),
  }),
  reviewNext: route({
    params: z.object({}),
    handle: ({ conductor }, _p, session) => conductor.next(session),
    // next() mounts an Item's stored artifact and returns its prompt text — a memory-out load
    // for a tainted-born Item (ADR-0020). Taint from the Item just served.
    taintConsumed: ({ reg }, value) => {
      const step = value as { done?: boolean; item?: string };
      return step?.done === false && step.item ? provenanceOfIds(reg, [step.item]) : [];
    },
  }),
  reviewSubmit: route({
    params: z.object({ signal: Signal }),
    handle: ({ conductor }, p, session) => conductor.submit(session, p.signal),
  }),
  reviewFinish: route({
    params: z.object({}),
    handle: ({ conductor }, _p, session) => conductor.finish(session),
    // The exit ticket names the Items reviewed this sitting (text the session surfaces at
    // close). Resolve their provenance so a tainted-origin Item taints the closing session.
    taintConsumed: ({ reg }, value) => {
      const ticket = value as { items?: string[] };
      return provenanceOfIds(reg, ticket?.items ?? []);
    },
  }),
  // Close a lesson Session with its exit ticket (roadmap 01): the Conductor composes the ticket
  // from this sitting's newly-ratified Items and closes the Session. The renderer mounts the
  // returned ticket as a quiz at session close. The review-session close is reviewFinish.
  closeSessionWithTicket: route({
    params: z.object({}),
    handle: ({ conductor }, _p, session) => conductor.closeSessionWithTicket(session),
    // The lesson-close exit ticket names the Items newly ratified this sitting. They were born
    // in this session, so a clean session stays clean; but a tainted-origin Item carried in via
    // an edit would taint here too — resolve their provenance for completeness (ADR-0020).
    taintConsumed: ({ reg }, value) => {
      const ticket = value as { items?: string[] };
      return provenanceOfIds(reg, ticket?.items ?? []);
    },
  }),
} as const;

function refuseResult(
  refused: string,
  reason: string,
  permitted: Refusal["permitted"] = [],
): Result<never> {
  return { ok: false, refusal: { refused, reason, permitted } };
}

type Method = keyof typeof ROUTES;

export class Dispatch {
  private readonly db: Database;
  private readonly reg: Registrar;
  private readonly canvas: Canvas;
  private readonly conductor: Conductor;
  private readonly sessions: Sessions;
  readonly journal: Journal;
  private now = 0;
  // One EventDigest per session, created lazily on the first event. In-memory like the
  // Canvas's mount state — a session's wake economy is ephemeral; the durable record is the
  // Journal and the Registrar.
  private readonly digesters = new Map<string, EventDigest>();
  // Where a session's Digests go. The server registers a sink when a client subscribes and
  // clears it when that client disconnects.
  private readonly sinks = new Map<string, DigestSink>();
  // Digests produced for a session whose subscriber is not currently attached — held until one
  // subscribes, then flushed in order. This is what makes a wake survive the agent's absence:
  // a Digest produced during the spawn-up window or the respawn gap (ADR-0017) is delivered to
  // the agent as soon as it (re)subscribes, never silently lost. A review session never
  // subscribes, so its Digests queue and are simply discarded when the session ends — correct
  // (doc 6 §8 decision 5). The queue is bounded by one session's wakes; v0.1 sessions are short.
  private readonly pending = new Map<string, Digest[]>();

  constructor(db: Database, warmWindowMs?: number) {
    this.db = db;
    // The Registrar's injected clock reads the in-flight request context, so one `nowMs`
    // governs every timestamp a call writes (ADR-0010).
    this.reg = new Registrar(db, () => this.now);
    // The Canvas holds in-memory mount state; it is pure policy/state, the renderer renders.
    this.canvas = new Canvas();
    // The Conductor drives offline review over the same Registrar + Canvas + injected clock;
    // its live queue is in-memory, its judge-deferred queue persists in `db`.
    this.conductor = new Conductor(db, this.reg, this.canvas, () => this.now);
    // The Sessions resume coordinator: the warm/cold decision over the same injected clock and
    // the configurable warm window (default ~4h; ADR-0013).
    this.sessions = new Sessions(
      this.reg,
      this.canvas,
      this.conductor,
      () => this.now,
      warmWindowMs,
    );
    this.journal = new Journal(db);
  }

  // Register (or replace) the Digest sink for a session — the socket front calls this when a
  // client sends a Subscribe frame. Returns an unsubscribe handle the server runs on
  // disconnect, so a dead socket never receives a push. Only the registered sink is replaced,
  // so a re-subscribe (warm-resume after a respawn) cleanly takes over delivery.
  subscribe(session: string, sink: DigestSink): () => void {
    this.sinks.set(session, sink);
    // Flush any wakes produced while no subscriber was attached, in order, so a late- or
    // re-attaching agent never misses a Digest.
    const queued = this.pending.get(session);
    if (queued && queued.length > 0) {
      this.pending.delete(session);
      for (const d of queued) sink(d);
    }
    return () => {
      if (this.sinks.get(session) === sink) this.sinks.delete(session);
    };
  }

  // The single seam. Takes a raw envelope; a malformed envelope, an unknown caller, an
  // unknown method, or malformed params each return a structured Refusal — never a throw.
  // Every round-trip is journaled with timing from the injected clock.
  //
  // Atomicity (roadmap storage; CONTEXT line 162: "records it in one transaction"): the state
  // mutation and the journal row that records it commit or roll back together. They share one
  // SQLite DB, so the handler's own `db.transaction` (record/ratify/taint) nests as a savepoint
  // inside this outer transaction — a journal append failure rolls the committed state change
  // back rather than leaving it durable but unjournaled (which would break verification replay,
  // ADR-0010). A journal failure also never throws out of `handle` into the socket callback: it
  // is caught and surfaced as a loud internal-error response (the failure was journaling itself,
  // so this error is not journaled), never a Refusal and never an uncaught throw.
  handle(raw: unknown): DispatchResponse {
    const parsed = DispatchRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return this.bareRefusal(raw, "malformed envelope", parsed.error.message);
    }
    const req = parsed.data;
    this.now = req.context.nowMs;

    try {
      return this.db.transaction(() => {
        const response = this.dispatch(req);
        this.journal.append({
          session: sessionOf(req),
          recordedMs: req.context.nowMs,
          request: req,
          response,
        });
        return response;
      })();
    } catch (e) {
      // The transaction rolled back: any state change and its journal row are both gone, so a
      // failed call leaves no half-committed mutation. Surface the failure loudly as an internal
      // error — never a Refusal — and journal it as a standalone row outside the rolled-back
      // transaction, so the failure is durably recorded (finding) without resurrecting the
      // mutation. A journal-append failure here (the failure being journaling itself) is the one
      // case nothing can record; we still return the error rather than throw into the socket
      // callback, so a single caller never hangs the connection.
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
    }
  }

  private dispatch(req: DispatchRequest): DispatchResponse {
    if (!KNOWN_CALLERS.has(req.caller)) {
      return refusalResponse(req, "unknown caller", `caller ${req.caller} is not recognized`);
    }
    // taintSession is the one method that lives at Dispatch, not the Registrar: it sets the
    // session flag and journals its cause. Routable over the wire here; also exposed as the
    // typed `taintSession` method for the in-process paste flow (the renderer's paste-taint guard).
    if (req.method === "taintSession") {
      const tp = TaintParams.safeParse(req.params);
      if (!tp.success)
        return refusalResponse(req, "taintSession", `malformed params: ${tp.error.message}`);
      this.applyTaint(req, tp.data.session, tp.data.cause);
      return okResponse(req, { tainted: true });
    }
    // emitEvent also lives at Dispatch, not the Registrar: it feeds the per-session
    // EventDigest and pushes any produced Digests to the subscriber. An event with no session
    // has nowhere to coalesce — refuse it rather than silently drop.
    if (req.method === "emitEvent") {
      const ep = EmitEventParams.safeParse(req.params);
      if (!ep.success)
        return refusalResponse(req, "emitEvent", `malformed params: ${ep.error.message}`);
      const session = sessionOf(req);
      if (session === null)
        return refusalResponse(req, "emitEvent", "an event must name its session in the context");
      this.ingestEvent(session, ep.data.event);
      return okResponse(req, { ingested: true });
    }
    const r = ROUTES[req.method as Method] as Route<unknown> | undefined;
    if (!r) {
      return refusalResponse(req, req.method, `unknown method ${req.method}`, [
        { method: "(known)", description: Object.keys(ROUTES).join(", ") },
      ]);
    }
    const p = r.params.safeParse(req.params);
    if (!p.success) {
      return refusalResponse(req, req.method, `malformed params: ${p.error.message}`);
    }

    const session = sessionOf(req);
    // Memory-out taint propagation (ADR-0020): a read returning a tainted-origin record
    // taints the reading session before the result is handed back. Numbers carry no taint;
    // only text-bearing records (Items) expose provenance, so only their routes propagate.
    //
    // A handler may throw two distinct kinds of failure, and they must not be conflated. A
    // ZodError is malformed inner content (e.g. Registrar's ItemSchema.parse on a stored
    // record whose shape the caller supplied) — a content-validation "no", correctly a
    // Refusal carrying a permitted alternative. Anything else (a bun:sqlite write error, a
    // corrupt fsrs/content column, a programming bug) is an internal error, NOT pedagogy: it
    // must be loud, journaled, and never mistaken for the teaching rules saying no (CONTEXT:
    // a Refusal is correct behavior; an internal error is a real failure). Returning it as a
    // Refusal would let the caller "follow a permitted alternative" and silently swallow a
    // lost DB write. The throw of an internal error rolls back the enclosing handle()
    // transaction (the journaled error row is dropped — the failed mutation must not persist).
    let result: Result<unknown>;
    try {
      result = r.handle(
        { reg: this.reg, canvas: this.canvas, conductor: this.conductor, sessions: this.sessions },
        p.data,
        session ?? "",
      );
    } catch (e) {
      if (e instanceof z.ZodError) {
        return refusalResponse(req, req.method, `rejected: ${e.message}`);
      }
      throw e;
    }
    // Stamp the calling Session's last-activity time from the injected clock (ADR-0013): the
    // warm/cold resume decision measures idle against real activity, not just open time. A
    // resumeTrack read is itself activity on the resumed Session, so it touches too; a closed
    // Session is left frozen (touchSession no-ops on it).
    if (session) this.reg.touchSession(session);
    if (result.ok) {
      const ctx = {
        reg: this.reg,
        canvas: this.canvas,
        conductor: this.conductor,
        sessions: this.sessions,
      };
      // The taint subject is the session the records were loaded into: the context session for
      // most routes, but a route may redirect it (cold resume seeds a fresh Session inside the
      // handler — the recap's taint lands on that new Session, not the sessionless request).
      const subject = r.taintSubject ? r.taintSubject(result.value) : session;
      if (subject) {
        const provenance = [
          ...(r.taintRecords ? r.taintRecords(result.value) : []),
          ...(r.taintConsumed ? r.taintConsumed(ctx, result.value, subject) : []),
        ];
        const tainting = provenance.filter((pr) => pr?.tainted);
        if (tainting.length > 0) {
          this.applyTaint(req, subject, {
            origin: "memory_out",
            detail: `${req.method} loaded ${tainting.length} tainted-origin record(s)`,
            records: [...new Set(tainting.map((pr) => pr.sessionId))],
          });
        }
      }
    }
    return result.ok
      ? okResponse(req, result.value)
      : { ...okResponse(req, null), result: { outcome: "refusal", refusal: result.refusal } };
  }

  // Explicit taint: the renderer's paste-taint guard drives this on a confirmed large paste
  // (ingestion tools are v0.4); it marks a session tainted with a journaled cause. Sticky
  // and idempotent (ADR-0020): tainting an already-tainted session preserves the original
  // cause — the first cause is the one the review UI shows.
  taintSession(session: string, cause: TaintCause, context: DispatchContext): void {
    this.now = context.nowMs;
    const req: DispatchRequest = {
      protocolVersion: PROTOCOL_VERSION,
      callId: `taint:${session}:${context.nowMs}`,
      caller: "renderer",
      method: "taintSession",
      params: { session, cause },
      context,
    };
    this.applyTaint(req, session, cause);
  }

  // Sticky-with-provenance core: set the flag if unset, and journal the cause exactly once.
  // Re-tainting is a no-op that preserves the original cause (idempotent).
  //
  // Atomicity (ADR-0020: taint is sticky, journaled with provenance): the flag write and the
  // cause-journal commit or roll back together. A session must never end up tainted with no
  // journaled cause — applyTaint is idempotent (early-returns once set), so a lost cause could
  // never be backfilled, and the review UI would show a tainted session it cannot explain. The
  // pair rides one transaction; when applyTaint runs inside handle()'s outer transaction (the
  // memory-out propagation path) it nests as a savepoint, so the whole call still commits or
  // rolls back as one unit.
  private applyTaint(req: DispatchRequest, session: string, cause: TaintCause): void {
    if (this.reg.sessionTainted(session)) return;
    const taintReq: DispatchRequest = {
      protocolVersion: PROTOCOL_VERSION,
      callId: `${req.callId}:taint`,
      caller: req.caller,
      method: "taintSession",
      params: { session, cause },
      context: req.context,
    };
    this.db.transaction(() => {
      this.reg.taintSession(session);
      this.journal.append({
        session,
        recordedMs: req.context.nowMs,
        request: taintReq,
        response: okResponse(taintReq, { tainted: true, cause }),
      });
    })();
  }

  sessionTainted(session: string): boolean {
    return this.reg.sessionTainted(session);
  }

  // Feed one event into the session's EventDigest and push every produced Digest to the
  // session's sink (if any). The EventDigest is created lazily on first use. The wake economy
  // is deterministic under the injected clock: each event carries its own `atMs`, so a
  // recorded session's Digests recompose byte-identically on replay.
  private ingestEvent(session: string, event: Event): void {
    let digester = this.digesters.get(session);
    if (!digester) {
      digester = new EventDigest(session);
      this.digesters.set(session, digester);
    }
    const digests = digester.ingest(event);
    const sink = this.sinks.get(session);
    if (sink) {
      for (const d of digests) sink(d);
    } else {
      // No subscriber attached: hold the wakes until one is, rather than dropping them.
      const queue = this.pending.get(session) ?? [];
      queue.push(...digests);
      this.pending.set(session, queue);
    }
  }

  // A malformed envelope never became a valid Dispatch call, so it is not journaled: the
  // Journal records round-trips whose requests re-parse for verification replay, and a row
  // that fails DispatchRequest.parse on read-back would break that invariant. The refusal
  // still returns to the caller; the failure is the caller's to handle.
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

// The calling session, from the injected context — the journal partition key and the taint
// subject. Ambient to the connection, the same for every call in a session, so a read keyed
// only by item id still journals and taints under its session.
function sessionOf(req: DispatchRequest): string | null {
  return req.context.session ?? null;
}

// `value` is coerced from undefined to null so it survives the journal's JSON round-trip:
// JSON.stringify drops undefined keys, and a missing `value` would fail re-parse on read.
function okResponse(req: DispatchRequest, value: unknown): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: req.callId,
    elapsedMs: 0,
    result: { outcome: "ok", value: value ?? null },
  };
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

// An internal error: a real failure on the call path (a SQLite write error, a corrupt stored
// record, a programming bug), distinct from a pedagogical Refusal. It carries no permitted
// alternatives — there is nothing to steer toward, the call simply failed — so a caller can
// never mistake a lost write for the teaching rules saying no.
function errorResponse(req: DispatchRequest, message: string): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: req.callId,
    elapsedMs: 0,
    result: { outcome: "error", error: { message } },
  };
}

import { createCliRenderer } from "@opentui/core";
import {
  callIdSource,
  type DispatchCall,
  type DispatchClient,
  KEEP_RECORDINGS,
  type MasteryEntry,
  type RecorderClock,
  recordingsDir,
  rendererRequest,
  resolveArtifact,
  SessionRecorder,
  Shell,
  type ShellMode,
  statusBarPrefab,
  teeStream,
} from "@tuitor/renderer";
import {
  type DispatchContext,
  type DispatchResponse,
  type ExitTicket,
  ExitTicket as ExitTicketSchema,
  type Item,
  Item as ItemSchema,
  type MountArtifact,
  PROTOCOL_VERSION,
  type ReviewStarted,
  ReviewStarted as ReviewStartedSchema,
  type ReviewStep,
  ReviewStep as ReviewStepSchema,
} from "@tuitor/schemas";
import { type Conn, call } from "./client";

// `tuitor review`: the offline-review driver (P1-2; doc 6 §8). Review runs with NO agent and NO model
// — the README's "review runs offline with zero tokens" promise. The Conductor (in tuitord) owns the
// due queue, the interleaving, the grading, and the exit ticket; this module is its renderer-side
// driver, sequencing the four Conductor routes (startReview → reviewNext/reviewSubmit → reviewFinish)
// over the live renderer the lesson loop already uses (Shell + the prefab registry), never a second
// renderer or a duplicated mount path.
//
// Why this is NOT the live driver (live.ts): a reviewNext mount happens INSIDE the Conductor's own
// canvas.mount, on the `reviewNext` route — and canvasOpFor only derives a CanvasOp for the bare
// mount/patch/unmount/advanceStep methods (dispatch.ts), so a review mount never reaches the live
// canvas push stream. The Conductor instead RETURNS the step (the Item + its artifactRef) on the
// reviewNext response, so the driver mounts it locally and waits for the learner's attempt. The
// attempt routes back through `reviewSubmit` (the Conductor grades it and tracks reviewed-well vs
// struggled for the exit ticket), not the lesson-loop `record` — see reviewClient below.

// The deterministic seams a review session needs. The clock rides the Dispatch context (ADR-0010 —
// the daemon journals against its own nowMs, but the CLI is a client and still hands one in); ids are
// minted off it so a recorded review replays byte-stably. makeRenderer/mode/recording mirror live.ts
// so the integration test stands a test renderer in for the real terminal (no real terminal, no API).
export type ReviewDeps = {
  clock?: () => number;
  sessionId?: () => string;
  makeRenderer?: typeof createCliRenderer;
  mode?: ShellMode;
  // The asciinema recording seam (P1-8), same shape as live.ts: the cast is teed off the renderer's
  // stdout into recordings/. A review session spends zero tokens but still records its frames.
  record?: boolean;
  out?: NodeJS.WriteStream;
  recordingClock?: RecorderClock;
  recordingsRoot?: string;
};

export type ReviewSession = {
  // The Shell the review widgets mount onto — exposed so the integration test asserts rendered frames
  // and drives the mounted quiz/flashcard.
  shell: Shell;
  // How many due Items the Conductor armed (startReview's count). Zero is a clean empty review.
  queued: number;
  // Resolves once the queue is drained (or the stop rule fired) and reviewFinish has run; carries the
  // exit ticket the Conductor composed. Awaited by the CLI command so it parks until review ends.
  done: Promise<ExitTicket>;
  // The activity the review attempts are logged under (a stable session-scoped id).
  activity: string;
  // End the review cleanly: stop the loop, finish (compose + return the ticket) if not already, and
  // destroy the renderer. Idempotent.
  stop(): void;
};

// The activity a review attempt is logged under. Review opens its own session+activity so the attempt
// rows have a real Activity FK (registrar.record), parallel to liveActivity in live.ts.
export function reviewActivity(session: string): string {
  return `${session}:review`;
}

// Build the renderer mount artifact for a queued review Item: reconstruct the FULL prefab props from
// the stored Item (its body decides quiz vs flashcard), reusing the same Item→props mapping the Scene
// gate affordance uses (buildGateAffordance). The Item's stored artifactRef carries an empty props
// record (the daemon stores the ref, the renderer rebuilds the props), so the Conductor's returned
// artifactRef is NOT enough on its own — we hydrate from the Item. context:"review" so the attempt is
// recorded as a review attempt (the FSRS due-only path). cloze/code_task/explain_back are not v0.1
// review-mountable here (no offline prefab for them yet), so they return undefined and the driver
// skips to the next Item (the degradation ladder lands on the next card, never a crash).
export function reviewArtifact(item: Item, activity: string): MountArtifact | undefined {
  if (item.body.format === "mcq") {
    return {
      kind: "prefab",
      name: "quiz",
      props: {
        item: item.id,
        activity,
        prompt: item.prompt,
        context: "review",
        hints: item.hints,
        mode: { format: "mcq", options: item.body.options, answerIndex: item.body.answerIndex },
      },
    };
  }
  if (item.body.format === "flashcard") {
    return {
      kind: "prefab",
      name: "flashcard",
      props: {
        item: item.id,
        activity,
        front: item.prompt,
        back: item.body.back,
        context: "review",
        hints: item.hints,
      },
    };
  }
  return undefined;
}

// The review session's Dispatch client over the socket. It assembles the renderer-role envelope (callId
// per session, session in context + declared params, clock on the context) exactly as the live
// SocketDispatchClient does — but it REWRITES a prefab's `record(attempted)` into `reviewSubmit`, so the
// quiz/flashcard prefab the registry mounts grades through the Conductor (which tracks reviewed-well vs
// struggled for the exit ticket) instead of the lesson-loop record path. Everything else (mayReveal,
// nextHintLevel, a `revealed` record) passes through untouched: reveal is still server-gated, hints are
// still pre-authored, and a learner-initiated reveal still records its lapse on the Item directly.
class ReviewDispatchClient implements DispatchClient {
  private readonly nextId: () => string;
  // Fired after a learner attempt (record(attempted) → reviewSubmit) round-trips OK, so the driver
  // advances to the next Item. Set per-mounted-Item by the driver; cleared after it fires so each
  // attempt advances exactly once. A non-attempt call (mayReveal, nextHintLevel, a reveal) never fires
  // it — those don't advance the queue.
  onAttemptOk: (() => void) | undefined;

  constructor(
    private readonly conn: Conn,
    private readonly session: string,
    private readonly clock: () => number,
  ) {
    this.nextId = callIdSource(session);
  }

  async call(c: DispatchCall): Promise<DispatchResponse> {
    const signal = (c.params as { signal?: { kind?: string } }).signal;
    const isAttempt = c.method === "record" && signal?.kind === "attempted";
    // A prefab's record(attempted) becomes reviewSubmit so the Conductor grades it (tracking
    // reviewed-well vs struggled for the exit ticket). Everything else passes through untouched —
    // reveal stays server-gated, hints stay pre-authored. Only the method rewrite is local; the
    // envelope (callId, the `session`-in-params rewrite, the clock context) is the shared renderer seam.
    const context: DispatchContext = { nowMs: this.clock(), session: this.session };
    const rewritten: DispatchCall = isAttempt ? { ...c, method: "reviewSubmit" } : c;
    const res = await call(this.conn, rendererRequest(rewritten, this.nextId(), context));
    if (isAttempt && res.result.outcome === "ok") {
      const fire = this.onAttemptOk;
      this.onAttemptOk = undefined;
      fire?.();
    }
    return res;
  }
}

function okValue(res: DispatchResponse, what: string): unknown {
  if (res.result.outcome === "refusal") {
    throw new Error(`review ${what} refused: ${res.result.refusal.reason}`);
  }
  if (res.result.outcome === "error") {
    throw new Error(`review ${what} failed: ${res.result.error.message}`);
  }
  return res.result.value;
}

// Stand up an offline-review session: open the session+activity, arm the due queue (startReview), then
// drive reviewNext/reviewSubmit/reviewFinish over a live renderer. REUSES the Shell + the prefab
// registry (resolveArtifact) — the same widgets a lesson mounts — plus the asciinema tee, with no
// duplicated mount logic. The loop is event-driven: mount the current Item, and re-poll reviewNext only
// once the learner has attempted it (an attempt routes through reviewClient → reviewSubmit, and the
// Conductor's reviewNext unmounts the prior Item server-side; the driver advances after a submit lands).
export async function startReviewSession(
  conn: Conn,
  track: string,
  deps: ReviewDeps = {},
): Promise<ReviewSession> {
  const clock = deps.clock ?? Date.now;
  const session = (deps.sessionId ?? (() => `review:${clock()}`))();
  const activity = reviewActivity(session);
  const make = deps.makeRenderer ?? createCliRenderer;

  // Open the session + an activity so review attempts have a real session/Activity FK (registrar.record).
  // The session is fresh — review never re-enters a lesson sitting. The Conductor's startReview is
  // cross-Track (it pulls EVERY due Item, dueReviews has no track filter), but the sessions row needs a
  // valid track FK; the caller binds it to the learner's most-recent Track (which always exists when
  // anything is due). The review queue itself is unaffected — it spans all Tracks regardless.
  okValue(
    await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `${session}-open`,
      caller: "renderer",
      method: "openSession",
      params: { id: session, track },
      context: { nowMs: clock(), session },
    }),
    "openSession",
  );
  okValue(
    await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `${session}-activity`,
      caller: "renderer",
      method: "openActivity",
      params: { id: activity, session, kind: "review" },
      context: { nowMs: clock(), session },
    }),
    "openActivity",
  );

  const client = new ReviewDispatchClient(conn, session, clock);

  const out = deps.out ?? process.stdout;
  const recorder =
    deps.record === false
      ? undefined
      : new SessionRecorder(
          deps.recordingsRoot ?? recordingsDir(conn.paths.dataDir),
          session,
          out.columns ?? 80,
          out.rows ?? 24,
          deps.recordingClock ?? Date.now,
          KEEP_RECORDINGS,
        );
  const stdout = recorder ? teeStream(out, recorder) : out;
  const renderer = await make({ exitOnCtrlC: false, stdout });
  const shell = new Shell(renderer, client, { clock, mode: deps.mode });

  // Arm the due queue. Zero due Items is a clean empty review (the Conductor returns queued:0 and the
  // first reviewNext is done at once) — surfaced to the learner, never an error.
  const started: ReviewStarted = ReviewStartedSchema.parse(
    okValue(
      await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `${session}-start`,
        caller: "renderer",
        method: "startReview",
        params: { session },
        context: { nowMs: clock(), session },
      }),
      "startReview",
    ),
  );

  // The pinned cost meter (P1-8): review spends zero tokens, so the bar shows the empty/zero context and
  // omits the token cell (statusbar prefab omits a fabricated $0). It is the surface that makes a review
  // session legibly token-free — a zero meter is the honest signal that no model ran.
  const emptyContext: { mastery: MasteryEntry[]; reviewDebt: number } = {
    mastery: [],
    reviewDebt: 0,
  };
  shell.mount(
    statusBarPrefab,
    { mastery: emptyContext.mastery, reviewDebt: emptyContext.reviewDebt },
    "pinned",
  );

  let stopped = false;
  let finished = false;
  let resolveDone: (t: ExitTicket) => void = () => {};
  let rejectDone: (e: unknown) => void = () => {};
  const done = new Promise<ExitTicket>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  // Finish the review: compose + return the exit ticket (which also closes the session) and mark done.
  // Idempotent — stop() and a natural drain both route here, the ticket is fetched once.
  const finish = async (): Promise<ExitTicket> => {
    if (finished) return done;
    finished = true;
    const ticket: ExitTicket = ExitTicketSchema.parse(
      okValue(
        await call(conn, {
          protocolVersion: PROTOCOL_VERSION,
          callId: `${session}-finish`,
          caller: "renderer",
          method: "reviewFinish",
          params: { session },
          context: { nowMs: clock(), session },
        }),
        "reviewFinish",
      ),
    );
    resolveDone(ticket);
    return ticket;
  };

  // Fetch the full Item record (for its body/hints) so the driver can rebuild the prefab props the
  // renderer mounts. The Conductor returns the artifactRef but its props are empty (the daemon stores
  // the ref, the renderer rebuilds props) — so the Item is the source of truth.
  const fetchItem = async (id: string): Promise<Item | undefined> => {
    const res = okValue(
      await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `${session}-item-${id}`,
        caller: "renderer",
        method: "itemState",
        params: { item: id },
        context: { nowMs: clock(), session },
      }),
      "itemState",
    );
    if (res === null) return undefined;
    return ItemSchema.parse(res);
  };

  // Advance to the next Item: call reviewNext, hydrate + mount it, and arm the per-Item submit watcher.
  // A done step finishes the review. A step whose Item can't be rebuilt offline (cloze/code_task/etc.,
  // or a vanished Item) is skipped — advance again, the degradation ladder lands on the next card.
  const advance = async (): Promise<void> => {
    if (stopped) return;
    const step: ReviewStep = ReviewStepSchema.parse(
      okValue(
        await call(conn, {
          protocolVersion: PROTOCOL_VERSION,
          callId: `${session}-next`,
          caller: "renderer",
          method: "reviewNext",
          params: { session },
          context: { nowMs: clock(), session },
        }),
        "reviewNext",
      ),
    );
    if (step.done) {
      await finish();
      return;
    }
    const item = await fetchItem(step.item);
    const artifact = item ? reviewArtifact(item, activity) : undefined;
    if (!artifact) {
      // The Conductor already mounted (and will unmount on the next reviewNext) — but this card cannot
      // render offline, so skip to the next Item rather than mounting a Floor the learner can't answer.
      await advance();
      return;
    }
    const resolved = resolveArtifact(artifact);
    const { renderable } = resolved.mountOn(shell, "flow");
    // The mounted widget grades through the review client → reviewSubmit, which the Conductor records
    // and uses to track reviewed-well/struggled. Arm the per-Item watcher so the FIRST attempt that
    // grades OK advances to the next card (each attempt advances exactly once).
    client.onAttemptOk = () => void advance().catch((e) => rejectDone(e));
    if (resolved.interactive) renderable.focus();
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    // Finish (compose the ticket + close the session) before tearing the renderer down, so an
    // early quit still yields a ticket. A finish failure rejects `done` loudly (never swallowed).
    void finish().catch((e) => rejectDone(e));
    shell.destroy();
    renderer.destroy();
    recorder?.close();
  };

  // Ctrl-C / bare `q` quits the review (no footer input in a review session, so `q` is always a quit
  // unless the mounted widget holds focus and is consuming it). Mirrors live.ts's quit handling.
  renderer.keyInput.on("keypress", (key: { name: string; ctrl: boolean }) => {
    if (key.ctrl && key.name === "c") stop();
  });

  // Kick off the first Item. A rejection (a lost socket, a malformed response) rejects `done` loudly.
  void advance().catch((e) => rejectDone(e));
  // Tear the renderer down once the ticket resolves (a natural drain) so the CLI command returns.
  const doneWithTeardown = done.finally(() => {
    if (!stopped) {
      stopped = true;
      shell.destroy();
      renderer.destroy();
      recorder?.close();
    }
  });

  return { shell, queued: started.queued, done: doneWithTeardown, activity, stop };
}

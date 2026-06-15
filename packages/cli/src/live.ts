import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCliRenderer } from "@opentui/core";
import {
  type CanvasSource,
  callIdSource,
  type DispatchCall,
  type DispatchClient,
  driveLive,
  KEEP_RECORDINGS,
  type LiveDriver,
  type RecorderClock,
  type ReviewableComponent,
  recordingsDir,
  registerExtensionSceneNodes,
  rendererRequest,
  SessionRecorder,
  Shell,
  type ShellMode,
  serializeCells,
  teeStream,
} from "@tuitor/renderer";
import type { CanvasOp, DispatchContext, DispatchResponse } from "@tuitor/schemas";
import { type Conn, call, nextCanvasOp, subscribeCanvas } from "./client";

// The CLI live session (live-session loop design §4): `tuitor learn`/`tuitor` run the renderer IN
// THIS process and subscribe to the daemon's Canvas push topic. The daemon stays authoritative —
// every pushed CanvasOp is the DELIVERY of an already-journaled mount/patch/unmount/advanceStep, so
// the renderer never moves protocol state; a learner gate advance still round-trips advanceStep
// (the SceneGate the live driver wires), a delivered step op only folds. The same op stream also
// carries the TRANSIENT progress pings (notice/trace + the tool/text/usage variants of the progress
// tree — progress-UX design §4): never journaled, never stored, pushed straight to the live sink, so
// the live driver folds them into the Shell's progress tree (showToolActivity/streamProse/setLiveUsage)
// in this real session. This module wires the three reused pieces together: a Dispatch client +
// CanvasSource over the one socket (client.ts), the renderer live driver + Shell (STEP B), and the
// real terminal renderer (createCliRenderer).
//
// One connection carries both directions: the live driver pulls CanvasOps off it (the daemon's
// pushes), and the Shell/SceneGate push Dispatch calls back down it (prefab attempts, gate advances,
// the learner-message footer). They are demultiplexed on the wire by `kind` (client.ts routeFrame).

// The Dispatch client the Shell and SceneGate run against, over the live socket. It assembles the
// renderer-role envelope exactly as the in-process LocalDispatchClient does (callId per session,
// session in context + declared params, clock on the context — ADR-0010 client clock seam) and
// sends it through the same single-flight `call`. The CanvasOp pushes ride the same connection but
// route to the CanvasSource, never to a `call` waiter (client.ts), so a push mid-call is never
// mistaken for its reply.
export class SocketDispatchClient implements DispatchClient {
  private readonly nextId: () => string;
  constructor(
    private readonly conn: Conn,
    private readonly session: string,
    private readonly clock: () => number,
  ) {
    this.nextId = callIdSource(session);
  }

  call(c: DispatchCall): Promise<DispatchResponse> {
    const context: DispatchContext = { nowMs: this.clock(), session: this.session };
    return call(this.conn, rendererRequest(c, this.nextId(), context));
  }
}

// The live driver's op feed over the socket: each next() pulls the next pushed CanvasOp (client.ts
// nextCanvasOp), blocking until one arrives. A lost connection rejects (driveLive surfaces it on
// `done`), never hangs. The session ends by the learner quitting (the renderer's stop), not by an
// end-of-stream sentinel — the daemon keeps running, so the push stream has no natural end.
function socketCanvasSource(conn: Conn): CanvasSource {
  return { next: () => nextCanvasOp(conn) };
}

// A live session's deterministic seams. The clock is the wall clock (the CLI is a client; replay
// determinism rides the daemon's own journaled nowMs), injected so a recorded session is testable.
export type LiveDeps = {
  clock?: () => number;
  // The terminal renderer factory, injected so the integration test stands a createTestRenderer in
  // for the real createCliRenderer (no real terminal, design §5). Defaults to the real one.
  makeRenderer?: typeof createCliRenderer;
  // The Shell screen mode (design §4). split-footer is the native-scrollback default a real terminal
  // wants (the conversation scrolls in real scrollback above the pinned footer); alternate-screen is
  // the boring robust fallback (one buffer, everything captured in the frame) — what the integration
  // test uses, since a test renderer cannot capture native scrollback. Defaults to split-footer.
  mode?: ShellMode;
  // The asciinema recording seam (P1-8; v0.2 "asciinema"). The session's terminal output is teed
  // into a `<session>.cast` under recordings/ — purely observational, never touching Dispatch/Journal
  // (recording.ts). `out` is the real terminal stream the renderer writes to AND the recorder mirrors
  // (defaults to process.stdout); `recordingClock` stamps the cast's wall-clock intervals (defaults to
  // Date.now — a cast is "what the terminal saw, when", the one deliberate wall-clock read, ADR-0010
  // untouched since a cast never re-drives anything); `recordingsRoot` overrides the recordings dir
  // (defaults to the daemon data dir's recordings/, resolved off the connection's paths). A test
  // injects all three for a deterministic cast under a throwaway dir. Set `record:false` to disable
  // (e.g. a renderer-less smoke path) — present-and-on is the live default.
  record?: boolean;
  out?: NodeJS.WriteStream;
  recordingClock?: RecorderClock;
  recordingsRoot?: string;
};

export type LiveSession = {
  // The Shell the live driver mounts onto — exposed so the integration test asserts rendered frames
  // and drives the learner-message footer / gate affordances.
  shell: Shell;
  client: SocketDispatchClient;
  // Resolves once the session ends (the learner quit, or the source/driver stopped). Awaited by the
  // CLI command so it parks until the learner leaves.
  done: Promise<void>;
  // Serialize the renderer's live frame and push it to the daemon via requestCells (v0.3 prereqs
  // §3/§7): the renderer-caller side of the cells round-trip. The daemon stores it so the agent's next
  // snapshot(detail:"cells") — the T3 self-review — sees the real screen. The renderer owns the geometry
  // and the daemon never captures the live buffer itself (architecture invariant). Fire-and-forget like
  // the other renderer pushes; awaited only by a test asserting the daemon stored the grid.
  pushCells(): Promise<DispatchResponse>;
  // Mount the renderer-side review-to-unlock pane for a quarantined Generated Component the daemon Refused
  // in a Restricted session (P1-6; ADR-0019). Full path: the daemon Refuses a fresh quarantined T3 in a
  // Restricted session and pushes a transient `review_component` op to the live canvas sink (dispatch.ts);
  // the live driver's apply() surfaces this pane automatically (show source → human y/N → approveComponent
  // → a learner_message wake re-mounts the now-approved component). Still exposed on the handle so a
  // test/host can drive the pane directly without a live daemon.
  reviewComponent(component: ReviewableComponent, onApproved?: () => void): void;
  // End the session cleanly: stop the driver, destroy the renderer (daemon keeps running; the agent
  // stops on session close). Idempotent.
  stop(): void;
};

// The live activity a gate attempt is logged under (design §4). A gate attempt records an
// activity_id for provenance/grouping — the gate-crossing rule checks only that an attempt exists,
// not which activity (registrar.ts). The agent opens its own activities for the lesson; the CLI
// can't observe those over the protocol, so it threads one stable session-scoped activity for the
// learner's gate attempts. Honest: the Signal names a real session activity, and the gate unlocks.
export function liveActivity(session: string): string {
  return `${session}:live`;
}

// A coalescing single-flight wrapper for an idempotent async producer (adversarial P2). Triggering it
// while a run is in flight does NOT start a second concurrent run — it schedules exactly ONE trailing
// run after the current one settles, so the last trigger's effect always lands without two runs ever
// overlapping. Used for the cost-meter refresh: a burst of `usage` ops would otherwise fire overlapping
// refreshes that race on the driver's single status-bar handle (read-then-unmount-then-remount is
// check-then-act) and could stack or orphan the pinned bar. `run` MUST guard its own errors (the
// cost-meter caller catches to stderr); the coalescer settles the in-flight latch in `finally` so it
// never wedges, but it does not invent error handling — a `run` that can reject must own that itself.
export function coalesceSingleFlight(run: () => Promise<void>): () => void {
  let inFlight = false;
  let queued = false;
  const fire = (): void => {
    if (inFlight) {
      queued = true;
      return;
    }
    inFlight = true;
    run().finally(() => {
      inFlight = false;
      if (queued) {
        queued = false;
        fire();
      }
    });
  };
  return fire;
}

// Stand up the live session: a renderer in this process, a Shell with the learner-message footer,
// and the live driver fed by the socket Canvas push stream — subscribed AFTER the renderer is up so
// the late-attach snapshot lands on a ready Shell (warm resume restores the canvas; cold starts
// empty and the agent seeds it). REUSES driveLive + Shell + the registry (STEP B) and the socket
// client (this file) — no duplicated mount/patch logic. `mode` keeps the alternate-screen fallback
// one flag away (split-footer is the native-scrollback default; design §4).
export async function startLiveSession(
  conn: Conn,
  session: string,
  deps: LiveDeps = {},
): Promise<LiveSession> {
  const clock = deps.clock ?? Date.now;
  const make = deps.makeRenderer ?? createCliRenderer;
  // The asciinema tee (P1-8): build the session recorder FIRST so the renderer is constructed with a
  // stdout that mirrors every flushed byte into the cast (opentui takes its stdout stream at
  // construction — recording.ts teeStream is the seam). The cast lands under recordings/ in the daemon
  // data dir (resolved off the connection's paths) so a session's cast sits beside its Journal. Purely
  // observational: it never touches Dispatch/Journal/replay (recording.ts), so it gates no pedagogy and
  // a recorder/tee failure only loses the cast, never the session. Absent (record:false) → the renderer
  // writes straight to `out` with no tee.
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
  const client = new SocketDispatchClient(conn, session, clock);
  const shell = new Shell(renderer, client, { input: { clock }, clock, mode: deps.mode });
  // The live Generated Component seam (M2/M5): the PluginHost loads the component's module TEXT by
  // dynamic-importing it as a data: URL (Bun resolves the loader from the mimetype). This is the real
  // load path the daemon's cleared mounts flow through; the driver supervises crashes (→ component_crash
  // Digest) and runs the bless admission gates, submitting the verdict via recordAdmission.
  const componentLoad = (source: string) =>
    import(`data:text/tsx;charset=utf-8,${encodeURIComponent(source)}`);
  // Register the enabled extensions' scene nodes BEFORE the first canvas op can mount one (roadmap 06
  // "The installed rung"). The renderer is a separate process from the daemon, so it cannot share the
  // daemon's in-process render/outline closures: it pulls the installed-rung SOURCE + export names from
  // the renderer-only enabledSceneNodes route and imports each, then registers the named exports. An
  // extension that no longer loads is logged and skipped — its node type degrades to the outline floor
  // (the ladder always lands), never a crashed session. A daemon with no extensions registers an empty
  // set (see registerLiveSceneNodes for why this load path differs from the component data:-URL one).
  await registerLiveSceneNodes(client);
  // After each applied op, drive the two read-side producers the audit named as half-wired (P1-5/P1-8):
  //  - usage op → refresh the DURABLE cost-meter footer (the transient header already mirrored the
  //    in-flight number; this reads `sessionUsage` for the cumulative total and re-mounts the pinned
  //    status-bar — the read side that was dead).
  //  - any mount (the agent's turn produced something on screen) → poll `judgeDeferred` and mount the
  //    explain-back self-grade card for any below-confidence verdict the judge handed to the learner
  //    (the self-grade producer that nothing read). A keyless deployment defers every explain-back to the
  //    learner, so this is the ONLY surface for them — review never waits on a model.
  // Fire-and-forget like every renderer push; a rejected read is surfaced loudly to stderr (never
  // swallowed) and only lags a footer/self-grade card — it gates no pedagogy.
  //
  // refreshCostMeter SINGLE-FLIGHT (adversarial P2): a burst of `usage` ops would otherwise fire
  // overlapping fire-and-forget refreshes that race on the driver's one status-bar handle
  // (read-then-unmount-then-remount is check-then-act) and can stack or orphan the pinned bar. The
  // coalescer holds one refresh in flight and folds concurrent `usage` ops into a single trailing
  // refresh, so the final cumulative number always lands without ever running two refreshes at once.
  // Built on the first `usage` op (the driver is in hand there); the same coalescer then serves every
  // later `usage` op, so two refreshes never overlap for the life of the session.
  let refreshCost: (() => void) | undefined;
  const onApplied = (op: CanvasOp, drv: LiveDriver): void => {
    if (op.type === "usage") {
      refreshCost ??= coalesceSingleFlight(async () => {
        await drv
          .refreshCostMeter()
          .catch((e) => process.stderr.write(`cost-meter refresh failed: ${String(e)}\n`));
      });
      refreshCost();
    }
    if (op.type === "mount") {
      drv
        .mountDeferredExplainBacks()
        .catch((e) => process.stderr.write(`explain-back producer failed: ${String(e)}\n`));
    }
  };
  const driver = driveLive(
    shell,
    client,
    socketCanvasSource(conn),
    liveActivity(session),
    // review: true enables the renderer-side review-to-unlock pane (P1-6) — a Restricted-session fresh
    // quarantined T3 the daemon Refused is reviewed by the human (show source → y/N → approveComponent),
    // so T3 is no longer dead in exactly the sessions where the trust ladder matters (ADR-0019).
    { load: componentLoad, review: true },
    clock,
    onApplied,
  );
  // Subscribe only once the Shell is ready to receive the late-attach snapshot (mounts then deltas).
  subscribeCanvas(conn, session);
  // Focus the footer input on startup so a keyboard learner can type to the tutor at once (F-FOCUS) —
  // opentui 0.4.1 autofocuses only on mouse-click. As mounts arrive the live driver hands focus to the
  // freshest interactive widget; Tab (below) cycles it back here.
  shell.focusInput();

  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    driver.stop();
    shell.destroy();
    renderer.destroy();
    // Flush + rotate the cast AFTER the renderer is destroyed (it has emitted its last bytes through
    // the tee). A header-only cast is still written for a session that drew nothing (recording.ts).
    recorder?.close();
  };
  // Ctrl-C always quits. Bare `q` quits ONLY in the neutral state — neither the footer input nor a
  // mounted widget holds focus — so a `q` typed into a short-answer quiz or the footer is input, not a
  // kill (Tab-focusing a widget leaves the footer unfocused, so checking the footer alone is not
  // enough). Tab cycles focus between the active mounted widget and the footer input — opentui 0.4.1
  // has no Tab traversal, so the host drives it: if the footer holds focus, Tab moves to the live
  // interactive widget (if any); otherwise Tab returns to the footer. The renderer is configured not to
  // exit on Ctrl-C itself (exitOnCtrlC:false) so teardown runs here: stop the driver and destroy the
  // renderer, then `done` resolves and the CLI command returns (the daemon keeps running).
  renderer.keyInput.on("keypress", (key: { name: string; ctrl: boolean }) => {
    const widgetFocused = driver.active()?.focused === true;
    if (
      (key.ctrl && key.name === "c") ||
      (key.name === "q" && shell.input?.focused !== true && !widgetFocused)
    ) {
      stop();
      return;
    }
    if (key.name === "tab") {
      const widget = driver.active();
      if (shell.input?.focused === true && widget) widget.focus();
      else shell.focusInput();
    }
  });
  // The renderer-caller cells push (v0.3 prereqs §3/§7): serialize the live frame and round-trip it into
  // the daemon's store. The agent's snapshot(detail:"cells") self-review then reads the real screen.
  const pushCells = (): Promise<DispatchResponse> =>
    client.call({ method: "requestCells", params: { cells: serializeCells(renderer) } });

  // `done` resolves when the driver loop ends (stop, or a lost connection rejecting the source).
  const done = driver.done.finally(() => stop());
  const reviewComponent = (component: ReviewableComponent, onApproved?: () => void): void =>
    driver.reviewComponent(component, onApproved);
  return { shell, client, done, pushCells, reviewComponent, stop };
}

// Pull the enabled extensions' scene-node SOURCE from the daemon (renderer-only enabledSceneNodes
// route) and register the named render/outline exports in the renderer process (roadmap 06 "The
// installed rung"). An installed extension's node then renders in a real `tuitor` session exactly as
// it does in the renderer tests. The source is the INSTALLED-rung row the install ceremony already
// reviewed (as trusted as a blessed component); we materialize it to a private temp module and import
// it. (We cannot reuse the Generated-Component `data:`-URL load seam here: a `data:` ESM import
// collapses NAMED exports under Bun, and scene nodes export `render`/`outline` BY NAME — a temp-file
// import surfaces them, matching the daemon's own filesystem import.) An extension whose module won't
// load, or whose named exports aren't functions, is skipped (registerExtensionSceneNodes drops a
// non-callable) — its node type degrades to the outline floor, never a crash. A failed route read
// leaves the registry empty (no extensions) — the session runs, unknown types floor.
async function registerLiveSceneNodes(client: DispatchClient): Promise<void> {
  const res = (await client.call({ method: "enabledSceneNodes", params: {} })).result;
  if (res.outcome !== "ok") return;
  const decls = (
    res.value as {
      sceneNodes: {
        type: string;
        source: string;
        moduleExt: string;
        rendererExport: string;
        outlineExport: string;
      }[];
    }
  ).sceneNodes;
  if (decls.length === 0) {
    registerExtensionSceneNodes([]);
    return;
  }
  const modRoot = mkdtempSync(join(tmpdir(), "tuitor-ext-nodes-"));
  const nodes: { type: string; render: unknown; outline: unknown }[] = [];
  for (const d of decls) {
    try {
      // Materialize under the module's REAL extension (.js/.ts/.mjs), not a forced .mjs: a TS-authored
      // scene node then imports through Bun's TS path exactly as the daemon's own filesystem import does.
      const file = join(modRoot, `${d.type}-${Date.now()}${d.moduleExt}`);
      writeFileSync(file, d.source);
      const mod = (await import(file)) as Record<string, unknown>;
      nodes.push({ type: d.type, render: mod[d.rendererExport], outline: mod[d.outlineExport] });
    } catch (e) {
      process.stderr.write(
        `extension scene node "${d.type}" failed to load (degrades to outline): ${String(e)}\n`,
      );
    }
  }
  registerExtensionSceneNodes(nodes);
}

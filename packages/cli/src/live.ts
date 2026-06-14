import { createCliRenderer } from "@opentui/core";
import {
  type CanvasSource,
  callIdSource,
  type DispatchCall,
  type DispatchClient,
  driveLive,
  rendererRequest,
  Shell,
  type ShellMode,
  serializeCells,
} from "@tuitor/renderer";
import type { DispatchContext, DispatchResponse } from "@tuitor/schemas";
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
  const renderer = await make({ exitOnCtrlC: false });
  const client = new SocketDispatchClient(conn, session, clock);
  const shell = new Shell(renderer, client, { input: { clock }, clock, mode: deps.mode });
  // The live Generated Component seam (M2/M5): the PluginHost loads the component's module TEXT by
  // dynamic-importing it as a data: URL (Bun resolves the loader from the mimetype). This is the real
  // load path the daemon's cleared mounts flow through; the driver supervises crashes (→ component_crash
  // Digest) and runs the bless admission gates, submitting the verdict via recordAdmission.
  const componentLoad = (source: string) =>
    import(`data:text/tsx;charset=utf-8,${encodeURIComponent(source)}`);
  const driver = driveLive(
    shell,
    client,
    socketCanvasSource(conn),
    liveActivity(session),
    { load: componentLoad },
    clock,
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
  return { shell, client, done, pushCells, stop };
}

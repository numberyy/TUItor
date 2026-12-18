import { createCliRenderer } from "@opentui/core";
import {
  callIdSource,
  type DispatchCall,
  type DispatchClient,
  driveLive,
  KEEP_RECORDINGS,
  type Lesson,
  type LiveSource,
  type RecorderClock,
  recordingsDir,
  rendererRequest,
  SessionRecorder,
  Shell,
  type ShellMode,
  teeStream,
} from "@tuitor/renderer";
import { type DispatchContext, type DispatchResponse, TrackState } from "@tuitor/schemas";
import { type Conn, call, nextLiveOp, subscribeLive } from "./client";

// The CLI live session: `tuitor learn`, `tuitor ask`, `tuitor resume` and `tuitor` run the renderer IN
// THIS process and subscribe to the daemon's live-screen push topic. The daemon stays authoritative:
// the screen pulls the Track's state from the record when it opens, and each pushed op (`track` after
// a tutor turn or an answer, and the transient `notice`, `text` and `usage`) is delivery only.
//
// One connection carries both directions: the live driver pulls LiveOps off it (the daemon's pushes),
// and the Lesson sends Dispatch calls back down it (answers). They are demultiplexed on the wire by
// `kind` (client.ts routeFrame).

// The Dispatch client the screen runs against, over the live socket. It assembles the renderer-role
// envelope (callId per session, session in context + declared params, clock on the context — ADR-0010
// client clock seam) and sends it through the same `call`. The pushes ride the same connection but route to the LiveSource, never to a `call` waiter
// (client.ts), so a push mid-call is never mistaken for its reply.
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

// A live session's deterministic seams. The clock is the wall clock (the CLI is a client; replay
// determinism rides the daemon's own journaled nowMs), injected so a recorded session is testable.
export type LiveDeps = {
  clock?: () => number;
  // The terminal renderer factory, injected so the integration test stands a createTestRenderer in
  // for the real createCliRenderer (no real terminal). Defaults to the real one.
  makeRenderer?: typeof createCliRenderer;
  // The Shell screen mode. split-footer is the native-scrollback default a real terminal wants;
  // alternate-screen is the robust fallback (one buffer, everything captured in the frame) — what the
  // integration test uses, since a test renderer cannot capture native scrollback.
  mode?: ShellMode;
  // The asciinema recording seam. The session's terminal output is teed into a `<session>.cast` under
  // recordings/ — purely observational, never touching Dispatch/Journal (recording.ts). `out` is the
  // real terminal stream the renderer writes to AND the recorder mirrors (defaults to process.stdout);
  // `recordingClock` stamps the cast's wall-clock intervals (defaults to Date.now — a cast is "what the
  // terminal saw, when", the one deliberate wall-clock read, ADR-0010 untouched since a cast never
  // re-drives anything); `recordingsRoot` overrides the recordings dir (defaults to the daemon data
  // dir's recordings/). Set `record:false` to disable — present-and-on is the live default.
  record?: boolean;
  out?: NodeJS.WriteStream;
  recordingClock?: RecorderClock;
  recordingsRoot?: string;
};

export type LiveSession = {
  // The Shell the lesson prints on — exposed so the integration test asserts rendered frames and
  // drives the composer.
  shell: Shell;
  client: SocketDispatchClient;
  // The Socratic lesson on screen; runLiveSession sends an `ask` sitting's question through it.
  lesson: Lesson;
  // Resolves once the session ends (the learner quit, or the source/driver stopped). Awaited by the
  // CLI command so it parks until the learner leaves.
  done: Promise<void>;
  // End the session cleanly: stop the driver, destroy the renderer (daemon keeps running; the agent
  // stops on session close). Idempotent.
  stop(): void;
};

// Stand up the live session: a renderer in this process, a Shell with the composer, and the live
// driver fed by the socket push stream.
export async function startLiveSession(
  conn: Conn,
  session: string,
  deps: LiveDeps = {},
): Promise<LiveSession> {
  const clock = deps.clock ?? Date.now;
  const make = deps.makeRenderer ?? createCliRenderer;
  // The asciinema tee: build the session recorder FIRST so the renderer is constructed with a stdout
  // that mirrors every flushed byte into the cast (opentui takes its stdout stream at construction —
  // recording.ts teeStream is the seam). A recorder/tee failure only loses the cast, never the session.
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
  const submit = (text: string): void => {
    driver.lesson.submit(text).catch((e) => shell.showNotice(`Not sent: ${String(e)}`, "error"));
  };
  const shell = new Shell(renderer, { input: { submit }, clock, mode: deps.mode });
  const source: LiveSource = { next: () => nextLiveOp(conn) };
  const driver = driveLive(shell, client, source);
  subscribeLive(conn, session);
  // The lesson so far comes from the record, not from pushes: a fresh lesson, a resume and a restarted
  // daemon all paint the same way. Pushes that arrive before this reply are newer, and the Lesson keeps
  // the newer state.
  const pulled = (await client.call({ method: "trackState", params: {} })).result;
  if (pulled.outcome === "ok") driver.lesson.apply(TrackState.parse(pulled.value), []);
  else shell.showNotice(`The lesson could not be read: ${JSON.stringify(pulled)}`, "error");
  // The status bar (keys and the session's tokens) shows from the start, not only after a model call.
  await driver
    .refreshStatusBar()
    .catch((e) => shell.showNotice(`The status bar could not be read: ${String(e)}`, "error"));
  // Focus the composer on startup so a keyboard learner can type to the tutor at once — opentui 0.4.1
  // autofocuses only on mouse-click — unless an open code question's editor took focus. Tab (below)
  // cycles focus between them.
  if (driver.lesson.codeEditor === undefined) shell.focusInput();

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
  // Ctrl-C always quits. The bare keys work ONLY in the neutral state — neither the composer nor the
  // editor holds focus — so a letter typed into an answer is input, not a command: `q` quits, `p`
  // prints the skill map, `r` asks the tutor to just tell (both lesson only). Tab moves focus — opentui
  // 0.4.1 has no Tab traversal, so the host drives it: from the composer to a code question's editor if
  // there is one, from there to the neutral state, and from the neutral state back to the composer. The
  // renderer is configured not to exit on Ctrl-C itself (exitOnCtrlC:false) so teardown runs here: stop
  // the driver and destroy the renderer, then `done` resolves and the CLI command returns (the daemon
  // keeps running).
  renderer.keyInput.on("keypress", (key: { name: string; ctrl: boolean }) => {
    if (key.ctrl && key.name === "c") {
      stop();
      return;
    }
    if (key.name === "tab") {
      const widget = driver.active();
      if (shell.input?.focused === true) {
        if (widget) widget.focus();
        else shell.input.blur();
      } else if (widget?.focused === true) {
        widget.blur();
      } else {
        shell.focusInput();
      }
      return;
    }
    const neutral = shell.input?.focused !== true && driver.active()?.focused !== true;
    if (!neutral || key.ctrl) return;
    if (key.name === "q") stop();
    else if (key.name === "p" && driver.lesson.teaching) driver.lesson.showProgress();
    else if (key.name === "r" && driver.lesson.teaching) {
      driver.lesson.tellMe().catch((e) => shell.showNotice(`Not sent: ${String(e)}`, "error"));
    }
  });

  // `done` resolves when the driver loop ends (stop, or a lost connection rejecting the source).
  const done = driver.done.finally(() => stop());
  return { shell, client, lesson: driver.lesson, done, stop };
}

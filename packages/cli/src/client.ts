import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { type DaemonPaths, probeLive, resolvePaths } from "@tuitor/daemon";
import {
  type DispatchRequest,
  type DispatchResponse,
  DispatchResponse as DispatchResponseSchema,
  FrameBuffer,
  FrameWriter,
  HandshakeReply,
  type Hello,
  type LiveOp,
  LivePush,
  PROTOCOL_VERSION,
  type SubscribeLive,
} from "@tuitor/schemas";
import { connect, type Socket, spawn } from "bun";

// The CLI's side of the socket (ADR-0003): a thin Dispatch client. It connects to a running
// tuitord — auto-spawning one, detached, if none is up — completes the protocol handshake,
// then sends Dispatch envelopes and reads framed responses. This is the plumbing the learn/
// resume commands (flow.ts) and `tuitor ping` sit on.
//
// NDJSON framing matches the server: one JSON object per line. A client connection is
// strictly request/response and single-flight here (the CLI sends one envelope, awaits one
// response) — concurrency lives on the daemon side across many connections.

export type Conn = {
  socket: Socket<ClientState>;
  paths: DaemonPaths;
};

type Settle<T = unknown> = { resolve: (value: T) => void; reject: (err: Error) => void };

type ClientState = {
  frames: FrameBuffer;
  writer: FrameWriter<ClientState>;
  // Settlers for the next Dispatch response (or handshake reply), in send order. Single-flight
  // in the CLI, but a queue keeps the framing honest if a caller ever pipelines. Rejected (not
  // just resolved) so a daemon death surfaces as a thrown error rather than an eternal await.
  waiters: Settle[];
  // A live learn/resume session also subscribes to the live-screen push topic (subscribe_live): the
  // daemon streams a `live` frame on this same connection each time something the screen shows
  // changes. They are demultiplexed from Dispatch responses by their `kind` discriminator (a response
  // carries none), exactly as the agent client demuxes Digest pushes, so a push can arrive mid-call
  // without corrupting the request/response pairing. Pushed ops not yet pulled queue here in arrival
  // order; the live driver's LiveSource drains them via the waiter, blocking when the queue is empty.
  liveOps: LiveOp[];
  liveWaiter?: Settle<LiveOp | undefined>;
  // Set once the socket closes or errors, so a call after the connection is gone fails fast.
  lost?: Error;
};

// The daemon died, or `tuitor stop` ran in another terminal.
const CONNECTION_LOST = "the daemon stopped";

// Connect to the daemon at `paths`, spawning and awaiting one if absent or stale. Completes
// the handshake before returning, so a returned Conn is ready for Dispatch envelopes.
export async function connectOrSpawn(
  env: Record<string, string | undefined> = process.env,
): Promise<Conn> {
  const paths = resolvePaths(env);
  if (!(await probeLive(paths.socketPath))) {
    await spawnDaemon(paths, env);
  }
  const socket = await openSocket(paths.socketPath);
  const welcome = await handshake(socket);
  // The stale-daemon trap (live finding: a lesson replayed a long-fixed refusal loop against a
  // day-old daemon): tuitord persists across CLI runs, so after a `git pull` or an edit the old
  // process keeps serving pre-upgrade behavior — invisibly, since the protocol version rarely
  // moves. Compare the daemon's start time against the newest mtime of the code it runs
  // (daemon + schemas sources; the agent is respawned per startAgent and the renderer runs in
  // THIS process, so those are always fresh). Warn loudly before any TUI takes the screen;
  // never block — the user may be mid-something and the running daemon still works, just old.
  const started = welcome.startedAtMs;
  if (started !== undefined) {
    const newest = newestSourceMtimeMs([
      new URL("../../daemon/src", import.meta.url).pathname,
      new URL("../../schemas/src", import.meta.url).pathname,
    ]);
    if (staleDaemon(started, newest)) {
      process.stderr.write(
        `tuitor: the running daemon started ${new Date(started).toLocaleString()}, before its ` +
          `source was last changed (${new Date(newest).toLocaleString()}) — it is serving the OLD ` +
          `build. Run \`tuitor stop\`, then retry to pick up the new one.\n`,
      );
    }
  }
  return { socket, paths };
}

// Pure comparison, exported for the test: a daemon that started before its own source last
// changed is running stale code. Equal timestamps are NOT stale (a just-spawned daemon on a
// just-edited tree races within the same millisecond).
export function staleDaemon(startedAtMs: number, newestSourceMtimeMs: number): boolean {
  return startedAtMs < newestSourceMtimeMs;
}

// Newest mtime across the .ts sources under `dirs` (recursive). A missing dir contributes
// nothing — a future packaged install may not ship sources, and "cannot tell" must not warn.
// Exported for the test.
export function newestSourceMtimeMs(dirs: string[]): number {
  let newest = 0;
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // no sources here — see above, absence is not staleness
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".ts")) {
        const m = statSync(p).mtimeMs;
        if (m > newest) newest = m;
      }
    }
  };
  for (const d of dirs) walk(d);
  return newest;
}

async function openSocket(socketPath: string): Promise<Socket<ClientState>> {
  return connect<ClientState>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = {
          frames: new FrameBuffer(),
          writer: new FrameWriter<ClientState>(),
          waiters: [],
          liveOps: [],
        };
      },
      data(socket, chunk) {
        for (const line of socket.data.frames.push(chunk.toString("utf8"))) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            // A corrupt/truncated frame from the daemon is a wire error: surface it to the
            // awaiting caller instead of throwing into Bun's data callback (which would hang
            // the pending await or crash the process).
            failConnection(socket, new Error("malformed frame from daemon"));
            return;
          }
          routeFrame(socket, parsed);
        }
      },
      drain(socket) {
        socket.data.writer.flush(socket);
      },
      close(socket) {
        failConnection(socket, new Error(CONNECTION_LOST));
      },
      error(socket) {
        failConnection(socket, new Error(CONNECTION_LOST));
      },
    },
  });
}

// Reject every outstanding waiter and mark the connection lost, so a daemon death (or a
// corrupt frame) surfaces as a thrown error the CLI can report — never an infinite hang.
// Idempotent: the first cause wins. The live waiter is rejected too so the live driver's
// run loop ends loudly (driveLive rejects its `done`) rather than hanging on a dead socket.
function failConnection(socket: Socket<ClientState>, err: Error): void {
  const st = socket.data;
  if (st.lost) return;
  st.lost = err;
  for (const w of st.waiters.splice(0)) w.reject(err);
  if (st.liveWaiter) {
    const w = st.liveWaiter;
    st.liveWaiter = undefined;
    w.reject(err);
  }
}

// Demultiplex one inbound frame: a `live` push feeds the live driver's LiveSource, everything
// else (a Dispatch response, the handshake reply) settles the next request waiter. The `kind`
// discriminator keeps the two streams apart — a push carries one, a response none — so a push
// landing mid-call never gets mistaken for that call's reply.
function routeFrame(socket: Socket<ClientState>, value: unknown): void {
  const push = LivePush.safeParse(value);
  if (push.success) {
    const st = socket.data;
    if (st.liveWaiter) {
      const w = st.liveWaiter;
      st.liveWaiter = undefined;
      w.resolve(push.data.op);
    } else {
      st.liveOps.push(push.data.op);
    }
    return;
  }
  const waiter = socket.data.waiters.shift();
  if (waiter) waiter.resolve(value);
}

function nextFrame(socket: Socket<ClientState>): Promise<unknown> {
  if (socket.data.lost) return Promise.reject(socket.data.lost);
  return new Promise((resolve, reject) => socket.data.waiters.push({ resolve, reject }));
}

// Register this connection as the session's live-screen subscriber: the daemon then streams `live`
// frames. Fire-and-forget — the frames arrive on the same connection and route through routeFrame
// into the op queue/waiter.
export function subscribeLive(conn: Conn, session: string): void {
  const frame: SubscribeLive = { kind: "subscribe_live", session };
  conn.socket.data.writer.write(conn.socket, frame);
}

// Pull the next pushed LiveOp — a queued one if present, otherwise the next to arrive. Rejects if
// the connection is already lost (the live driver surfaces it, never hangs). This is the
// LiveSource.next() the live driver consumes; the loop ends when the connection closes (reject) —
// the renderer's own stop() is what cleanly ends a live session, not an end-of-stream sentinel.
export function nextLiveOp(conn: Conn): Promise<LiveOp | undefined> {
  const st = conn.socket.data;
  const ready = st.liveOps.shift();
  if (ready !== undefined) return Promise.resolve(ready);
  if (st.lost) return Promise.reject(st.lost);
  return new Promise((resolve, reject) => {
    st.liveWaiter = { resolve, reject };
  });
}

async function handshake(
  socket: Socket<ClientState>,
): Promise<Extract<HandshakeReply, { kind: "welcome" }>> {
  const reply = nextFrame(socket);
  const hello: Hello = { kind: "hello", protocolVersion: PROTOCOL_VERSION };
  socket.data.writer.write(socket, hello);
  const parsed = HandshakeReply.parse(await reply);
  if (parsed.kind !== "welcome") {
    socket.end();
    throw new Error(`handshake refused: ${parsed.refusal.reason}`);
  }
  return parsed;
}

// Send one Dispatch envelope, await its framed response. The response is parsed against the
// schema so a corrupt frame surfaces as a typed error, never a silent wrong shape.
export async function call(conn: Conn, request: DispatchRequest): Promise<DispatchResponse> {
  const reply = nextFrame(conn.socket);
  conn.socket.data.writer.write(conn.socket, request);
  return DispatchResponseSchema.parse(await reply);
}

export function disconnect(conn: Conn): void {
  conn.socket.end();
}

// Spawn tuitord detached and wait until it is serving. The child outlives this CLI (the
// daemon is shared across clients), so it is spawned detached; its stderr goes to the log in the
// runtime dir, so a daemon that does not start says why there and this error shows it. Readiness
// is the pid file appearing AND the socket answering a connect — polled, never slept on a
// fixed timer, so a fast machine returns fast and a slow one still waits.
async function spawnDaemon(
  paths: DaemonPaths,
  env: Record<string, string | undefined>,
): Promise<void> {
  mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
  // The child writes its stderr from offset 0 without truncating, so a new spawn starts a new log.
  rmSync(paths.logPath, { force: true });
  spawn({
    cmd: ["bun", new URL("../../daemon/src/main.ts", import.meta.url).pathname],
    env: env as Record<string, string>,
    stdio: ["ignore", "ignore", Bun.file(paths.logPath)],
    // Detach: the daemon is a shared service, not a child of this CLI invocation.
    detached: true,
  }).unref();

  if (await waitFor(async () => existsSync(paths.pidPath) && (await probeLive(paths.socketPath)))) {
    return;
  }
  const log = existsSync(paths.logPath) ? readFileSync(paths.logPath, "utf8").trim() : "";
  throw new Error(log || "tuitord did not become ready");
}

// Poll a condition on a fixed small interval up to a bound; false when the bound runs out. No
// wall-clock assertions ride on this — it gates a spawn, and the daemon comes up in well under the
// bound on any machine that can run the test at all.
async function waitFor(cond: () => Promise<boolean>, tries = 200, stepMs = 25): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (await cond()) return true;
    await Bun.sleep(stepMs);
  }
  return false;
}

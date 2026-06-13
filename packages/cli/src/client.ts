import { existsSync } from "node:fs";
import { type DaemonPaths, probeLive, resolvePaths } from "@tuitor/daemon";
import {
  type DispatchRequest,
  type DispatchResponse,
  DispatchResponse as DispatchResponseSchema,
  FrameBuffer,
  FrameWriter,
  HandshakeReply,
  type Hello,
  PROTOCOL_VERSION,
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

type Settle = { resolve: (value: unknown) => void; reject: (err: Error) => void };

type ClientState = {
  frames: FrameBuffer;
  writer: FrameWriter<ClientState>;
  // Settlers for the next framed value, in send order. Single-flight in the CLI, but a
  // queue keeps the framing honest if a caller ever pipelines. Rejected (not just resolved)
  // so a daemon death surfaces as a thrown error rather than an eternal await.
  waiters: Settle[];
  // Set once the socket closes or errors, so a call after the connection is gone fails fast.
  lost?: Error;
};

const CONNECTION_LOST = "daemon connection lost";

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
  await handshake(socket);
  return { socket, paths };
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
          const waiter = socket.data.waiters.shift();
          if (waiter) waiter.resolve(parsed);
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
// Idempotent: the first cause wins.
function failConnection(socket: Socket<ClientState>, err: Error): void {
  const st = socket.data;
  if (st.lost) return;
  st.lost = err;
  for (const w of st.waiters.splice(0)) w.reject(err);
}

function nextFrame(socket: Socket<ClientState>): Promise<unknown> {
  if (socket.data.lost) return Promise.reject(socket.data.lost);
  return new Promise((resolve, reject) => socket.data.waiters.push({ resolve, reject }));
}

async function handshake(socket: Socket<ClientState>): Promise<void> {
  const reply = nextFrame(socket);
  const hello: Hello = { kind: "hello", protocolVersion: PROTOCOL_VERSION };
  socket.data.writer.write(socket, hello);
  const parsed = HandshakeReply.parse(await reply);
  if (parsed.kind !== "welcome") {
    socket.end();
    throw new Error(`handshake refused: ${parsed.refusal.reason}`);
  }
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
// daemon is shared across clients), so it is spawned detached with its own stdio. Readiness
// is the pid file appearing AND the socket answering a connect — polled, never slept on a
// fixed timer, so a fast machine returns fast and a slow one still waits.
async function spawnDaemon(
  paths: DaemonPaths,
  env: Record<string, string | undefined>,
): Promise<void> {
  spawn({
    cmd: ["bun", new URL("../../daemon/src/main.ts", import.meta.url).pathname],
    env: env as Record<string, string>,
    stdio: ["ignore", "ignore", "ignore"],
    // Detach: the daemon is a shared service, not a child of this CLI invocation.
    detached: true,
  }).unref();

  await waitFor(async () => existsSync(paths.pidPath) && (await probeLive(paths.socketPath)));
}

// Poll a condition on a fixed small interval up to a bound. No wall-clock assertions ride on
// this — it gates a spawn, and the daemon comes up in well under the bound on any machine
// that can run the test at all.
async function waitFor(cond: () => Promise<boolean>, tries = 200, stepMs = 25): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (await cond()) return;
    await Bun.sleep(stepMs);
  }
  throw new Error("tuitord did not become ready");
}

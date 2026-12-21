import {
  type Digest,
  DigestPush,
  type DispatchRequest,
  type DispatchResponse,
  DispatchResponse as DispatchResponseSchema,
  FrameBuffer,
  FrameWriter,
  HandshakeReply,
  type Hello,
  PROTOCOL_VERSION,
  type Subscribe,
} from "@tuitor/schemas";
import { connect, type Socket } from "bun";
import type { AgentMove, AgentPort, EmitTurnMove } from "./port";

// The agent's side of the socket (ADR-0017): tuitor-agent is an ordinary, unprivileged Dispatch
// client — the same front door as the renderer and the CLI, with no special path. It connects
// to tuitord, completes the protocol handshake, subscribes to its session's Digests, then runs
// the shared wake loop: each pushed Digest drives the configured AgentPort's turn, whose moves
// are sent back as Dispatch envelopes (the agent caller). A move is one Dispatch call (AgentMove
// === DispatchMove). The SAME loop drives both adapters — the deterministic scripted port and the
// pi port (ADR-0002, ADR-0017).
//
// Two frame kinds arrive on this one connection after the handshake: Digest pushes (kind
// "digest", out-of-band wakes) and Dispatch responses (no kind, the reply to a move we sent).
// They are demultiplexed by `kind`, so a Digest never gets mistaken for a response and a wake
// can land mid-turn without corrupting the request/response pairing.

type Settle<T> = { resolve: (value: T) => void; reject: (err: Error) => void };

type AgentState = {
  frames: FrameBuffer;
  writer: FrameWriter<AgentState>;
  // Settlers for outstanding Dispatch responses, in send order — moves are single-flight
  // (await each before the next), but the queue keeps framing honest under any interleaving.
  // Rejected (not just resolved) so a daemon death surfaces as a thrown error, never a hang.
  waiters: Settle<unknown>[];
  // Pushed Digests not yet handled, in arrival order. The wake loop drains this; a Digest that
  // arrives while a turn is in flight queues here rather than racing the response pairing.
  digests: Digest[];
  // A waiter for the next Digest, when the wake loop is idle and waiting for one.
  digestWaiter?: Settle<Digest>;
  // Set once the socket closes or errors, so a call made after the connection is gone fails
  // immediately instead of waiting for a frame that will never arrive.
  lost?: Error;
  // Run once when the connection is lost: the daemon owns the tutor process, which then ends, also in
  // the middle of a model call.
  onLost: () => void;
};

const CONNECTION_LOST = "daemon connection lost";

export type AgentConn = {
  socket: Socket<AgentState>;
  session: string;
  callId: () => string;
};

// Connect to tuitord at `socketPath`, handshake, and subscribe to `session`'s Digests. Returns
// a ready connection the wake loop drives. The agent never auto-spawns the daemon (tuitord
// spawns the agent, ADR-0017, not the reverse), so a missing daemon is a hard connect error.
export async function connectAgent(
  socketPath: string,
  session: string,
  onLost: () => void,
): Promise<AgentConn> {
  const socket = await openSocket(socketPath, onLost);
  await handshake(socket);
  subscribe(socket, session);
  return { socket, session, callId: callIdSource(session) };
}

async function openSocket(socketPath: string, onLost: () => void): Promise<Socket<AgentState>> {
  return connect<AgentState>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = {
          frames: new FrameBuffer(),
          writer: new FrameWriter<AgentState>(),
          waiters: [],
          digests: [],
          onLost,
        };
      },
      data(socket, chunk) {
        for (const line of socket.data.frames.push(chunk)) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            // A corrupt/truncated frame from the daemon is a wire error, not a response.
            // Surface it to the awaiting caller instead of throwing into Bun's data callback
            // (which nothing routes to a waiter and would otherwise hang every pending await).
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

// Reject every outstanding waiter (responses and the idle Digest waiter) and mark the
// connection lost, so a daemon death or a corrupt frame surfaces as a thrown error the wake
// loop / caller can act on, never an infinite await. Idempotent: the first cause wins.
function failConnection(socket: Socket<AgentState>, err: Error): void {
  const st = socket.data;
  if (st.lost) return;
  st.lost = err;
  for (const w of st.waiters.splice(0)) w.reject(err);
  if (st.digestWaiter) {
    const w = st.digestWaiter;
    st.digestWaiter = undefined;
    w.reject(err);
  }
  st.onLost();
}

// Demultiplex one inbound frame: a Digest push goes to the wake loop, anything else is the
// reply to the move we are awaiting. The `kind` discriminator keeps the two streams apart.
function routeFrame(socket: Socket<AgentState>, value: unknown): void {
  const push = DigestPush.safeParse(value);
  if (push.success) {
    const st = socket.data;
    if (st.digestWaiter) {
      const w = st.digestWaiter;
      st.digestWaiter = undefined;
      w.resolve(push.data.digest);
    } else {
      st.digests.push(push.data.digest);
    }
    return;
  }
  const waiter = socket.data.waiters.shift();
  if (waiter) waiter.resolve(value);
}

function nextResponse(socket: Socket<AgentState>): Promise<unknown> {
  if (socket.data.lost) return Promise.reject(socket.data.lost);
  return new Promise((resolve, reject) => socket.data.waiters.push({ resolve, reject }));
}

// Await the next pushed Digest — a queued one if present, otherwise the next to arrive. A
// connection already lost rejects rather than waiting forever.
function nextDigest(conn: AgentConn): Promise<Digest> {
  const st = conn.socket.data;
  const ready = st.digests.shift();
  if (ready !== undefined) return Promise.resolve(ready);
  if (st.lost) return Promise.reject(st.lost);
  return new Promise((resolve, reject) => {
    st.digestWaiter = { resolve, reject };
  });
}

async function handshake(socket: Socket<AgentState>): Promise<void> {
  const reply = nextResponse(socket);
  const hello: Hello = { kind: "hello", protocolVersion: PROTOCOL_VERSION };
  socket.data.writer.write(socket, hello);
  const parsed = HandshakeReply.parse(await reply);
  if (parsed.kind !== "welcome") {
    socket.end();
    throw new Error(`handshake refused: ${parsed.refusal.reason}`);
  }
}

function subscribe(socket: Socket<AgentState>, session: string): void {
  const frame: Subscribe = { kind: "subscribe", session };
  socket.data.writer.write(socket, frame);
}

// Send one Dispatch move (method + params) as the agent caller, await its framed response.
// The clock rides the context (ADR-0010); the caller injects `nowMs`. The session is filled
// into both the context and the params of every call — routes that don't declare a `session`
// param ignore the extra key (Zod strips unknowns) — so a move never names wire framing or
// which session it is in, the same single split the renderer makes (one mechanism, no flag).
async function emitMove(
  conn: AgentConn,
  call: { method: string; params: Record<string, unknown> },
  nowMs: number,
): Promise<DispatchResponse> {
  const params = { ...call.params, session: conn.session };
  const request: DispatchRequest = {
    protocolVersion: PROTOCOL_VERSION,
    callId: conn.callId(),
    caller: "agent",
    method: call.method,
    params,
    context: { nowMs, session: conn.session },
  };
  const reply = nextResponse(conn.socket);
  conn.socket.data.writer.write(conn.socket, request);
  return DispatchResponseSchema.parse(await reply);
}

// Emit one move during a turn: a `dispatch` move goes over the socket, awaiting its response,
// returned so the port can act on it. This is the single emit both adapters share, bound to the
// connection by `bindEmit` so a port never names wire framing or the session.
function emitTurnMove(conn: AgentConn, move: AgentMove, nowMs: number): Promise<DispatchResponse> {
  return emitMove(conn, move.call, nowMs);
}

// Bind the shared per-turn emit to a connection: the EmitTurnMove a port receives in `turn`.
export function bindEmit(conn: AgentConn): EmitTurnMove {
  return (move, nowMs) => emitTurnMove(conn, move, nowMs);
}

// The one shared wake loop (ADR-0002, ADR-0017): run the port's `start` once, then receive Digests
// and drive the port's turn, until `stop` is signalled (the agent process idles between wakes —
// tuitord supervises its lifetime). `clock()` advances ONCE per wake (the scripted adapter stamps
// every move of the wake with it, so a recorded session replays byte-stably). The turn is awaited
// before parking on the next Digest, so a wake never interleaves with the next.
export async function runWakeLoop(
  conn: AgentConn,
  port: AgentPort,
  clock: () => number,
  stop: { stopped: boolean },
): Promise<void> {
  const emit = bindEmit(conn);
  await port.start?.(emit, clock());
  while (!stop.stopped) {
    let digest: Digest;
    try {
      digest = await nextDigest(conn);
    } catch (err) {
      // Parked on the next Digest when the daemon stops supervising us (socket close → the digest
      // waiter rejects with CONNECTION_LOST): this is the agent's normal end-of-life, not a fault —
      // tuitord owns our lifetime and there is no wake to recover for. End the loop quietly so a clean
      // shutdown does not surface an unhandled rejection. A rejection that is NOT a lost connection (or
      // any error raised DURING a turn, below) is a real failure and still throws — never swallowed.
      if (conn.socket.data.lost) return;
      throw err;
    }
    if (stop.stopped) return;
    await port.turn(digest, emit, clock());
  }
}

export function disconnectAgent(conn: AgentConn): void {
  conn.socket.end();
}

// A counter-backed callId source. The agent assigns its own ids per session so journal
// partitioning and verification have stable keys; the daemon never invents them.
function callIdSource(session: string): () => string {
  let n = 0;
  return () => `${session}-a${n++}`;
}

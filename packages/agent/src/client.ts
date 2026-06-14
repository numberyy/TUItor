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
// pi port — so production runs the path the integration suite exercises (ADR-0002, ADR-0017).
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
export async function connectAgent(socketPath: string, session: string): Promise<AgentConn> {
  const socket = await openSocket(socketPath);
  await handshake(socket);
  subscribe(socket, session);
  return { socket, session, callId: callIdSource(session) };
}

async function openSocket(socketPath: string): Promise<Socket<AgentState>> {
  return connect<AgentState>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = {
          frames: new FrameBuffer(),
          writer: new FrameWriter<AgentState>(),
          waiters: [],
          digests: [],
        };
      },
      data(socket, chunk) {
        for (const line of socket.data.frames.push(chunk.toString("utf8"))) {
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
export function nextDigest(conn: AgentConn): Promise<Digest> {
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
export async function emitMove(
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

// Forward one reasoning-trace update to the daemon (THINKING-TRACES): a lightweight `agentTrace`
// Dispatch over the SAME connection — the agent caller, naming this session. It is NOT a tutoring move:
// it never journals, never moves protocol state, and is not routed through the move path; the daemon
// pushes the text straight to the live canvas sink and answers `{traced:true}`. Fire-and-forget by
// construction (the throttle calls it synchronously from a timer), so it returns the in-flight promise
// for the caller to ignore, but it still registers a response waiter via emitMove — the daemon answers
// every frame, and skipping the waiter would mis-pair a real move's response. A send on a lost
// connection rejects (handled by the caller's void), never a silent hang. The clock rides the context
// for envelope shape only; a trace is never journaled, so its timestamp is inert.
export function emitTrace(conn: AgentConn, text: string, nowMs: number): Promise<DispatchResponse> {
  return emitMove(conn, { method: "agentTrace", params: { text } }, nowMs);
}

// Forward one tool-activity row to the daemon (progress-UX §4/§6): an `agentTool` Dispatch over the SAME
// connection, the agent caller, naming this session. Same transient side channel as emitTrace — never a
// tutoring move, never journaled, never protocol state: the daemon pushes a `tool` CanvasOp straight to the
// live canvas sink (the row mutates in place by `id`, phase start→end) and answers `{traced:true}`. The
// params are the CanvasOp payload minus its `type` tag (the daemon stamps it). Fire-and-forget by
// construction (called from a pi hook), but it still registers a response waiter via emitMove — the daemon
// answers every frame and skipping the waiter would mis-pair a real move's response. A send on a lost
// connection rejects (the caller's void), never a silent hang. The timestamp is inert (not journaled).
export function emitToolActivity(
  conn: AgentConn,
  op: {
    phase: "start" | "end";
    id: string;
    name: string;
    summary?: string;
    ok?: boolean;
    ms?: number;
  },
  nowMs: number,
): Promise<DispatchResponse> {
  return emitMove(conn, { method: "agentTool", params: { ...op } }, nowMs);
}

// Forward one streaming tutor-prose tail update to the daemon (progress-UX §4/§6): an `agentText` Dispatch,
// same transient bypass as emitToolActivity/emitTrace — the daemon pushes a `text` CanvasOp straight to the
// sink (the full-contrast streaming tail), never journaled. The journaled prose record stays the post-turn
// markdown mount, which destroys/replaces this tail; the two never coexist.
export function emitText(conn: AgentConn, text: string, nowMs: number): Promise<DispatchResponse> {
  return emitMove(conn, { method: "agentText", params: { text } }, nowMs);
}

// Emit one move during a turn: a `dispatch` move goes over the socket, awaiting its response,
// returned so the port can feed it back to the model. This is the single emit both adapters share
// — the pi port hands the model's tool calls to it, the scripted port hands its fixture moves to
// it — bound to the connection by `bindEmit` so a port never names wire framing or the session.
function emitTurnMove(conn: AgentConn, move: AgentMove, nowMs: number): Promise<DispatchResponse> {
  return emitMove(conn, move.call, nowMs);
}

// Bind the shared per-turn emit to a connection: the EmitTurnMove a port receives in `turn`.
export function bindEmit(conn: AgentConn): EmitTurnMove {
  return (move, nowMs) => emitTurnMove(conn, move, nowMs);
}

// Apply one turn's moves in order, returning the Dispatch responses so a caller (the fixture
// recorders, the loud-failure suite) can assert what the daemon answered. A thin wrapper over
// the shared emit for callers that already have the whole move list in hand (the scripted
// fixture path); the live wake loop drives the port's `turn` instead, which emits as it goes.
export async function applyMoves(
  conn: AgentConn,
  moves: AgentMove[],
  nowMs: number,
): Promise<DispatchResponse[]> {
  const responses: DispatchResponse[] = [];
  for (const move of moves) {
    responses.push(await emitTurnMove(conn, move, nowMs));
  }
  return responses;
}

// The one shared wake loop (ADR-0002, ADR-0017): receive Digests, drive the configured port's
// turn, until `stop` is signalled (the agent process idles between wakes — tuitord supervises
// its lifetime). It owns the per-wake clock: `clock()` advances ONCE per wake and every move the
// turn emits shares that wake's timestamp (the port passes it to each emit), so a recorded
// session replays byte-stably and the scripted/pi adapters keep one journaled cadence. The turn
// is awaited before parking on the next Digest, so a wake never interleaves with the next. This
// is the path PRODUCTION runs for the pi port too — there is no parallel pi loop.
export async function runWakeLoop(
  conn: AgentConn,
  port: AgentPort,
  clock: () => number,
  stop: { stopped: boolean },
): Promise<void> {
  const emit = bindEmit(conn);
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

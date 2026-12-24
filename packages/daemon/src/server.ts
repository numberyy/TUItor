import { chmodSync, mkdirSync, rmSync } from "node:fs";
import {
  type Digest,
  type DigestPush,
  type DispatchResponse,
  FrameBuffer,
  FrameWriter,
  HandshakeRefusal,
  Hello,
  type LiveOp,
  type LivePush,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  type Refusal,
  Subscribe,
  SubscribeLive,
  Welcome,
} from "@tuitor/schemas";
import type { Socket } from "bun";
import type { Dispatch } from "./dispatch";

// tuitord's socket front (ADR-0003, ADR-0017): the daemon owns all state; the renderer, the
// agent loop, and the CLI are unprivileged clients over this Unix socket. Framing is NDJSON
// (one JSON object per line). Every connection is a small state machine: it begins
// `awaiting_hello`, and the first frame must be a protocol Hello. A matching version gets a
// Welcome and the connection turns `ready`; a mismatch, a malformed Hello, or any non-Hello
// first frame gets a HandshakeRefusal then a disconnect. Once ready, each frame is a
// Dispatch envelope handed verbatim to Dispatch.handle and the response framed back.
//
// Security boundary, stated honestly: Bun 1.3 exposes no SO_PEERCRED on Unix sockets, so we
// cannot read the connecting peer's uid in-process. The uid boundary is enforced entirely by
// filesystem permissions — the socket sits in a 0700 directory we own and is itself chmod
// 0600 — so only our own uid can connect. This is a real boundary (the kernel enforces the
// directory's execute/search bit), but it is permission-based, not a per-connection
// credential check; do not read it as the latter.

// When this daemon process started — carried on every Welcome so a client can detect the
// stale-daemon-after-upgrade trap (a persistent daemon serving pre-upgrade behavior; see the
// Welcome schema's note). Module load time is process start for our purposes: the server module
// loads once, at boot.
const STARTED_AT_MS = Date.now();

type Phase = "awaiting_hello" | "ready" | "closing";

type ConnState = {
  phase: Phase;
  // Pending bytes not yet terminated by a newline, plus the line splitter. Capped at
  // MAX_FRAME_BYTES (UTF-8 bytes): a frame that grows past the cap without a newline is
  // hostile or a bug and the connection is refused.
  frames: FrameBuffer;
  // Backpressure-aware NDJSON writer: a large response may not fit a single socket.write, so
  // the unwritten tail is buffered and flushed on `drain` rather than silently truncated.
  writer: FrameWriter<ConnState>;
  // Set when this connection subscribed to a session's Digests (sent a Subscribe frame).
  // Run on disconnect so a dead socket is dropped from the daemon's sink registry — a later
  // re-subscribe (e.g. a respawned agent) cleanly takes over delivery.
  unsubscribe?: () => void;
  // Set when this connection subscribed to a session's live-screen pushes (a subscribe_live frame).
  // A separate handle from the Digest one: the agent subscribes to Digests, a live renderer to the
  // live screen; both are dropped on disconnect.
  unsubscribeLive?: () => void;
  // The session a live renderer's subscription names. On disconnect the daemon reaps that session's
  // agent child (F-AGENTLEAK) so a live quit never leaks an orphan pi-agent on the long-lived daemon.
  // The next `tuitor resume` opens a new Session and starts a new agent.
  liveSession?: string;
  // Per-connection tail promise while an async container run is in flight so frames on the SAME
  // connection stay strictly ordered while OTHER connections execute concurrently without blocking.
  inFlight?: Promise<void>;
};

export type ServerHandle = {
  socketPath: string;
  stop: () => Promise<void>;
};

// Start listening. The caller owns the Dispatch (and thus the DB); the server only frames
// bytes and routes them — it touches no DB directly, so the entrypoint keeps WAL checkpoint
// and pid/readiness housekeeping (main.ts). `stop()` closes the listener and removes the
// socket node.
export function startServer(
  dispatch: Dispatch,
  socketPath: string,
  runtimeDir: string,
): ServerHandle {
  // 0700 runtime dir: only our uid may search it, so only our uid can reach the socket.
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  chmodSync(runtimeDir, 0o700);

  const listener = Bun.listen<ConnState>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = {
          phase: "awaiting_hello",
          frames: new FrameBuffer(),
          writer: new FrameWriter<ConnState>(),
        };
      },
      data(socket, chunk) {
        onData(dispatch, socket, chunk);
      },
      drain(socket) {
        socket.data.writer.flush(socket);
      },
      close(socket) {
        disconnect(dispatch, socket);
      },
      error(socket) {
        disconnect(dispatch, socket);
      },
    },
  });

  // 0600 socket: belt-and-suspenders with the 0700 dir. chmod after listen creates the node.
  chmodSync(socketPath, 0o600);

  return {
    socketPath,
    async stop() {
      listener.stop(true);
      try {
        rmSync(socketPath);
      } catch {
        // Already gone (e.g. a second stop, or the dir was cleaned) — nothing to undo.
      }
    },
  };
}

function onData(dispatch: Dispatch, socket: Socket<ConnState>, chunk: Uint8Array): void {
  const st = socket.data;
  if (st.phase === "closing") return;

  const lines = st.frames.push(chunk);
  for (const line of lines) {
    handleFrame(dispatch, socket, line);
    if (socket.data.phase === "closing") return;
  }

  // After draining every complete line, an over-cap remainder is an unterminated frame too
  // large to be legitimate (hostile or a bug): refuse and disconnect rather than buffer it
  // unboundedly. push() extracts all newline-terminated lines, so any over-cap leftover has
  // no frame boundary in sight.
  if (st.frames.overCap()) {
    refuseAndClose(socket, "oversized frame", `frame exceeds ${MAX_FRAME_BYTES} bytes`);
  }
}

function handleFrame(dispatch: Dispatch, socket: Socket<ConnState>, line: string): void {
  const st = socket.data;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    if (st.phase === "awaiting_hello") {
      refuseAndClose(socket, "handshake", "first frame was not valid JSON");
    } else {
      // Garbage mid-stream after a good handshake: refuse this frame's worth and keep the
      // connection so a wedged client can recover, but a frame with no callId gets "".
      writeFrame(socket, malformedResponse("frame was not valid JSON"));
    }
    return;
  }

  if (st.phase === "awaiting_hello") {
    const hello = Hello.safeParse(parsed);
    if (!hello.success) {
      refuseAndClose(socket, "handshake", "first frame was not a Hello");
      return;
    }
    if (hello.data.protocolVersion !== PROTOCOL_VERSION) {
      refuseAndClose(
        socket,
        "protocol version",
        `daemon speaks v${PROTOCOL_VERSION}, client offered v${hello.data.protocolVersion}`,
      );
      return;
    }
    st.phase = "ready";
    writeFrame(
      socket,
      Welcome.parse({
        kind: "welcome",
        protocolVersion: PROTOCOL_VERSION,
        startedAtMs: STARTED_AT_MS,
      }),
    );
    return;
  }

  // Ready: a Subscribe frame registers this connection as the session's Digest sink; anything
  // else is a Dispatch envelope. The Subscribe is recognised by its `kind` discriminator,
  // which a Dispatch response never carries. Re-subscribing on one connection replaces the
  // prior registration (the unsubscribe handle is swapped), so no sink is ever leaked.
  if (isSubscribe(parsed)) {
    const sub = Subscribe.safeParse(parsed);
    if (!sub.success) {
      // A frame that claims `kind:"subscribe"` but fails the schema (e.g. a non-string
      // session) is malformed, not pedagogy: refuse this frame's worth and keep the
      // connection, matching the mid-stream garbage branch. Never throw into the socket
      // callback — Refusals are structured returns.
      writeFrame(socket, malformedResponse("malformed subscribe frame"));
      return;
    }
    st.unsubscribe?.();
    st.unsubscribe = dispatch.subscribe(sub.data.session, (digest) => pushDigest(socket, digest));
    return;
  }

  // A subscribe_live frame registers this connection as the session's live-screen sink — a SECOND
  // push topic mirroring Subscribe. Re-subscribing swaps the prior registration so no sink leaks.
  if (isSubscribeLive(parsed)) {
    const sub = SubscribeLive.safeParse(parsed);
    if (!sub.success) {
      writeFrame(socket, malformedResponse("malformed subscribe_live frame"));
      return;
    }
    st.unsubscribeLive?.();
    st.liveSession = sub.data.session;
    st.unsubscribeLive = dispatch.subscribeLive(sub.data.session, (op) => pushLiveOp(socket, op));
    return;
  }

  // Hand the raw value to Dispatch. Fast-path synchronous execution when this connection has no
  // in-flight async work and the request needs no container run; otherwise run asynchronously off
  // the event loop so a slow/infinite container run on one session never blocks other sessions.
  if (st.inFlight === undefined && !dispatch.needsAsyncRun(parsed)) {
    writeFrame(socket, dispatch.handle(parsed));
    return;
  }
  const prev = st.inFlight ?? Promise.resolve();
  const next = prev
    .then(async () => {
      if (socket.data.phase !== "ready") return;
      const response = await dispatch.handleAsync(parsed);
      if (socket.data.phase === "ready") writeFrame(socket, response);
    })
    .finally(() => {
      if (st.inFlight === next) st.inFlight = undefined;
    });
  st.inFlight = next;
}

// A connection dropping: clear both push-sink registrations, and close the screen of any session whose
// live screen this connection drove: its tutor stops, and a quick question is forgotten.
function disconnect(dispatch: Dispatch, socket: Socket<ConnState>): void {
  const st = socket.data;
  st.unsubscribe?.();
  st.unsubscribeLive?.();
  if (st.liveSession !== undefined) dispatch.closeScreen(st.liveSession);
  st.phase = "closing";
}

function isSubscribe(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "subscribe"
  );
}

function isSubscribeLive(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "subscribe_live"
  );
}

function pushDigest(socket: Socket<ConnState>, digest: Digest): void {
  const frame: DigestPush = { kind: "digest", digest };
  writeFrame(socket, frame);
}

function pushLiveOp(socket: Socket<ConnState>, op: LiveOp): void {
  const frame: LivePush = { kind: "live", op };
  writeFrame(socket, frame);
}

function refuseAndClose(socket: Socket<ConnState>, refused: string, reason: string): void {
  const frame: HandshakeRefusal = HandshakeRefusal.parse({
    kind: "handshake_refusal",
    protocolVersion: PROTOCOL_VERSION,
    refusal: { refused, reason, permitted: [] } satisfies Refusal,
  });
  socket.data.phase = "closing";
  writeFrame(socket, frame);
  socket.end();
}

function writeFrame(socket: Socket<ConnState>, value: unknown): void {
  if (socket.readyState !== 1 && socket.data.phase !== "closing") return;
  // Backpressure-aware: a large frame that does not fit one socket.write is buffered and
  // flushed on `drain`, never silently truncated mid-line.
  socket.data.writer.write(socket, value);
}

function malformedResponse(reason: string): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: "",
    elapsedMs: 0,
    result: { outcome: "refusal", refusal: { refused: "frame", reason, permitted: [] } },
  };
}

import {
  type DispatchRequest,
  type DispatchResponse,
  DispatchResponse as DispatchResponseSchema,
  HandshakeReply,
  type Hello,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { connect, type Socket } from "bun";

// A minimal renderer-role client for the real-process integration suite. It is the learner's
// side: it sets up the Track/Session (the CLI learn flow) and emits the learner events that
// wake the agent. Kept tiny and inline — the integration test drives real tuitord and real
// tuitor-agent processes; this is just the third client at the same front door. Single-flight
// request/response, exactly like the CLI client.

type RClientState = {
  buffer: string;
  waiters: ((value: unknown) => void)[];
};

export type RendererClient = {
  socket: Socket<RClientState>;
  session: string;
  call: (
    method: string,
    params: Record<string, unknown>,
    nowMs: number,
  ) => Promise<DispatchResponse>;
  close: () => void;
};

export async function connectRenderer(
  socketPath: string,
  session: string,
): Promise<RendererClient> {
  const socket = await connect<RClientState>({
    unix: socketPath,
    socket: {
      open(s) {
        s.data = { buffer: "", waiters: [] };
      },
      data(s, chunk) {
        s.data.buffer += chunk.toString("utf8");
        let nl = s.data.buffer.indexOf("\n");
        while (nl !== -1) {
          const line = s.data.buffer.slice(0, nl);
          s.data.buffer = s.data.buffer.slice(nl + 1);
          if (line.trim().length > 0) {
            const w = s.data.waiters.shift();
            if (w) w(JSON.parse(line));
          }
          nl = s.data.buffer.indexOf("\n");
        }
      },
    },
  });

  const nextFrame = (): Promise<unknown> =>
    new Promise((resolve) => socket.data.waiters.push(resolve));

  // Handshake before returning.
  const reply = nextFrame();
  const hello: Hello = { kind: "hello", protocolVersion: PROTOCOL_VERSION };
  socket.write(`${JSON.stringify(hello)}\n`);
  const parsed = HandshakeReply.parse(await reply);
  if (parsed.kind !== "welcome")
    throw new Error(`renderer handshake refused: ${parsed.refusal.reason}`);

  let n = 0;
  return {
    socket,
    session,
    async call(method, params, nowMs) {
      // The renderer always knows its session; inject it into every call's params. Routes
      // that don't declare a `session` param ignore the extra key (Zod strips unknowns), and
      // those that do (openTrack, upsertConcept, record, …) get it without the caller naming it.
      const withSession = { ...params, session };
      const request: DispatchRequest = {
        protocolVersion: PROTOCOL_VERSION,
        callId: `${session}-r${n++}`,
        caller: "renderer",
        method,
        params: withSession,
        context: { nowMs, session },
      };
      const frame = nextFrame();
      socket.write(`${JSON.stringify(request)}\n`);
      return DispatchResponseSchema.parse(await frame);
    },
    close() {
      socket.end();
    },
  };
}

// Poll a condition on a fixed small interval up to a bound. No wall-clock assertion rides on this —
// it gates a cross-process effect (the agent's turn, often gated on the agent SUBPROCESS cold start,
// landing in the daemon's state). The poll EXITS EARLY on success, so the bound is a generous ceiling
// sized for full-suite CPU contention (the happy path returns in well under a second — the whole
// teach→…→schedule flow runs in ≈2s when this file runs ALONE), not a budget the happy path spends —
// ≈120s at 25ms/try. The agent SUBPROCESS cold start starves badly when the ~19 other real-process
// test files spawn their own daemon/agent/judge subprocesses concurrently (observed >60s on an 8-core
// box at load ~10 — the prior 60s ceiling clipped it); 120s clears that worst case decisively while a
// warm round-trip still returns in well under a second, so this only widens the worst case, never the norm.
export async function waitUntil(
  cond: () => Promise<boolean>,
  tries = 4800,
  stepMs = 25,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (await cond()) return;
    await Bun.sleep(stepMs);
  }
  throw new Error("condition did not hold in time");
}

import {
  type DispatchContext,
  type DispatchRequest,
  type DispatchResponse,
  type InternalError,
  PROTOCOL_VERSION,
  type Refusal,
} from "@tuitor/schemas";

// The renderer's seam onto Dispatch (CONTEXT: Dispatch). A Prefab never grades and never
// decides pedagogy: when the learner submits an answer, takes a hint, asks to reveal, or
// ratifies a card, the Prefab asks Dispatch through this client. Mechanically this is the
// step-4 socket protocol's request/response envelope — the renderer is one more Dispatch
// client over the Unix socket. We model it as a small interface so prefabs and the shell
// stay testable with no daemon and no socket: a scripted client answers in-process, the
// playback driver replays recorded responses, and the socket client sends the envelope over
// the wire. The clock and session ride the context (ADR-0010), never an ambient read and never
// a Prefab's concern.

// What a Prefab hands the client: a method name and its params. The full envelope (callId,
// caller, context) is the client's to assemble — a Prefab knows pedagogy moves, not wire
// framing or which session it is in. Some daemon routes (record) also carry `session` in
// their params; the client fills it from its own session so Prefabs never name it.
export type DispatchCall = { method: string; params: Record<string, unknown> };

// A DispatchClient turns a Prefab's pedagogy move into a Dispatch round-trip. It is the
// only path from the UI to learner memory. A Refusal comes back as a structured response
// (outcome "refusal"), never a thrown error — the Prefab renders the permitted alternatives.
export interface DispatchClient {
  call(call: DispatchCall): Promise<DispatchResponse>;
}

// The result a Prefab usually wants: the ok value, the Refusal to render, or the internal
// error to surface. A Refusal is the teaching rules saying no (pedagogy); an error is a real
// failure (a lost DB write, a bug) — a Prefab must never treat one as the other (finding).
export type CallResult =
  | { outcome: "ok"; value: unknown }
  | { outcome: "refusal"; refusal: Refusal }
  | { outcome: "error"; error: InternalError };

// The synchronous Dispatch surface the renderer talks to in-process (the daemon's Dispatch
// satisfies this without importing the daemon into the renderer's types). Over the socket
// the same shape is async; both are wrapped behind DispatchClient.
export interface DispatchLike {
  handle(raw: unknown): DispatchResponse;
}

// Assemble a DispatchRequest from a Prefab's call: caller is always "renderer", the session
// is injected into the context and (where the route declares the key) into the params, and
// the clock rides the context so replay stays byte-stable.
export function rendererRequest(
  call: DispatchCall,
  callId: string,
  context: DispatchContext,
): DispatchRequest {
  const params =
    context.session !== undefined && "session" in call.params
      ? { ...call.params, session: context.session }
      : call.params;
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller: "renderer",
    method: call.method,
    params,
    context,
  };
}

// A counter-backed callId source. The renderer assigns its own ids per session so journal
// partitioning and verification have stable keys; the daemon never invents them.
export function callIdSource(session: string): () => string {
  let n = 0;
  return () => `${session}-r${n++}`;
}

// The in-process client: wraps a Dispatch-like object behind the async DispatchClient seam.
// The clock is injected (a Clock returning nowMs) — no ambient Date.now on the UI path.
// This is the client prefabs run against in tests and the daemon-attached renderer reuses.
export class LocalDispatchClient implements DispatchClient {
  private readonly nextId: () => string;
  constructor(
    private readonly dispatch: DispatchLike,
    private readonly session: string,
    private readonly clock: () => number,
  ) {
    this.nextId = callIdSource(session);
  }

  async call(call: DispatchCall): Promise<DispatchResponse> {
    const context: DispatchContext = { nowMs: this.clock(), session: this.session };
    return this.dispatch.handle(rendererRequest(call, this.nextId(), context));
  }
}

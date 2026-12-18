import {
  type DispatchContext,
  type DispatchRequest,
  type DispatchResponse,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";

// The renderer's seam onto Dispatch (CONTEXT: Dispatch). The screen never grades and never
// decides pedagogy: when the learner answers, the screen asks Dispatch through this client. Over
// the socket it is one more Dispatch client; in tests a scripted client answers. The clock and
// session ride the context (ADR-0010), never an ambient read.

// What the screen hands the client: a method name and its params. The full envelope (callId,
// caller, context) is the client's to assemble. A route that carries `session` in its params gets
// it filled from the client's own session.
export type DispatchCall = { method: string; params: Record<string, unknown> };

// A DispatchClient turns a screen action into a Dispatch round-trip. It is the only path from the UI
// to learner memory. A Refusal comes back as a structured response (outcome "refusal"), never a
// thrown error.
export interface DispatchClient {
  call(call: DispatchCall): Promise<DispatchResponse>;
}

// Assemble a DispatchRequest from a screen call: caller is always "renderer", the session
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

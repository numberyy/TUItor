import { z } from "zod";

// The Dispatch envelope (doc 6 §3): the single typed front door. Every call from every
// client rides a request envelope and gets a response envelope back — full envelopes
// both directions, caller identity, timing. The clock and any randomness are injected
// through the request context; harness logic never reads them ambiently (ADR-0010).
// A mismatched protocol version fails parse, so the handshake refuses the connection.

// 2: the live screen's push topic replaced the canvas push, and the Digest is the learner's message.
export const PROTOCOL_VERSION = 2 as const;

// Who sends a call: the learner's side (the CLI and the screen), the tutor agent, or the MCP server.
export const Caller = z.enum(["renderer", "agent", "mcp"]);
export type Caller = z.infer<typeof Caller>;

// Injected ambient state. `nowMs` is the only clock; `seed` the only randomness source.
// `session` is the calling session — the Journal partition key. It rides the context, not the
// params: it is ambient to the connection, like the clock, and the same for every call in a
// session. Absent for calls that need no session (the home screen's course list).
export const DispatchContext = z.object({
  nowMs: z.number().int().nonnegative(),
  seed: z.number().int().optional(),
  session: z.string().optional(),
});
export type DispatchContext = z.infer<typeof DispatchContext>;

export const DispatchRequest = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  callId: z.string(),
  caller: Caller,
  method: z.string(),
  params: z.unknown(),
  context: DispatchContext,
});
export type DispatchRequest = z.infer<typeof DispatchRequest>;

// A permitted alternative the Registrar offers when it refuses (e.g. "hint level 1").
export const PermittedAlternative = z.object({
  method: z.string(),
  description: z.string(),
});
export type PermittedAlternative = z.infer<typeof PermittedAlternative>;

// The Registrar saying no, helpfully (CONTEXT: Refusal). A Refusal is correct behavior,
// not an error — a structured return value carrying what was refused, why, and the
// permitted alternatives that steer the caller.
export const Refusal = z.object({
  refused: z.string(),
  reason: z.string(),
  permitted: z.array(PermittedAlternative),
});
export type Refusal = z.infer<typeof Refusal>;

// An internal error: a thrown failure on the call path that is NOT a pedagogical Refusal —
// a SQLite write error, a corrupt stored record, a programming bug. It must never be dressed
// as a Refusal (CONTEXT: a Refusal is correct behavior, the teaching rules saying no, never
// an error): a caller that treats a lost DB write as "the rules said no" follows a permitted
// alternative and the real failure is silently swallowed. So internal errors get their own
// outcome — loud, journaled, carrying no permitted alternatives.
export const InternalError = z.object({
  message: z.string(),
});
export type InternalError = z.infer<typeof InternalError>;

export const DispatchResponse = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  callId: z.string(),
  // Reserved for response latency; intentionally always 0. Real wall-clock elapsed is
  // an ambient read that would break byte-identical verification replay (ADR-0010), so it is
  // not measured — the request's injected `nowMs` is the only timing carrier (the Journal
  // stamps `recordedMs` from it). Do not wire UI or perf logic onto this field; it is a
  // placeholder for a future deterministic measure, not a latency.
  elapsedMs: z.number().nonnegative(),
  result: z.discriminatedUnion("outcome", [
    z.object({ outcome: z.literal("ok"), value: z.unknown() }),
    z.object({ outcome: z.literal("refusal"), refusal: Refusal }),
    z.object({ outcome: z.literal("error"), error: InternalError }),
  ]),
});
export type DispatchResponse = z.infer<typeof DispatchResponse>;

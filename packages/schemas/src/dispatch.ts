import { z } from "zod";

// The Dispatch envelope (doc 6 §3): the single typed front door. Every call from every
// client rides a request envelope and gets a response envelope back — full envelopes
// both directions, caller identity, timing. The clock and any randomness are injected
// through the request context; harness logic never reads them ambiently (ADR-0010).
// A mismatched protocol version fails parse, so the handshake refuses the connection.

export const PROTOCOL_VERSION = 1 as const;

// `judge` (v0.2) is the daemon-supervised tuitor-judge child: an unprivileged Dispatch client like
// the agent, additive to the enum (a prior reader fails its parse loudly on it, never mistakes it).
export const Caller = z.enum(["renderer", "agent", "conductor", "mcp", "judge"]);
export type Caller = z.infer<typeof Caller>;

// Injected ambient state. `nowMs` is the only clock; `seed` the only randomness source.
// `session` is the calling session — the Journal partition key and the Taint subject. It
// rides the context, not the params: it is ambient to the connection, like the clock, and
// the same for every call in a session (a record's birth-session in params is data, a
// separate thing). Absent only for pre-session calls (none in v0.1).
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

// The encode-before-test gate's permitted alternatives (audit P0-1; pre-v1 audit §2c). The Registrar
// refuses a first interactive quiz mounted against a Concept with no prior encoding event this session
// (no scene/worked-example mount, no flashcard front shown, no presentation moment on that Concept's
// Episode) — premature retrieval, not retrieval practice — and steers the agent to encode first, OR to
// author the question as one coupled-pretest unit (question + answer-bearing instruction + corrective
// feedback as one authored artifact), the only cold-question shape the science admits. Shared here so the
// gate, the agent, and the gate's tests reference one source, not a hand-built object per call site (the
// posture `mayReveal`'s hint alternatives already take). The methods name the move the agent should make
// next; the gate composes these into the `mount` Refusal's `permitted` array.
export const ENCODE_FIRST_ALTERNATIVE: PermittedAlternative = {
  method: "mount",
  description:
    "Mount a scene or worked example first so the learner encodes the concept before being tested on it.",
};
export const COUPLED_PRETEST_ALTERNATIVE: PermittedAlternative = {
  method: "mount",
  description:
    "Mount the question as one coupled-pretest unit — a prequestion immediately followed by answer-bearing instruction and corrective feedback, authored together — never a standalone cold quiz.",
};
export const ENCODE_BEFORE_TEST_ALTERNATIVES: PermittedAlternative[] = [
  ENCODE_FIRST_ALTERNATIVE,
  COUPLED_PRETEST_ALTERNATIVE,
];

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
// outcome — loud, journaled, carrying no permitted alternatives. Additive (the third outcome
// variant); the protocol version is unchanged because every prior reader still parses ok and
// refusal, and a reader that does not know `error` fails its discriminated parse loudly rather
// than mistaking the failure for pedagogy.
export const InternalError = z.object({
  message: z.string(),
});
export type InternalError = z.infer<typeof InternalError>;

export const DispatchResponse = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  callId: z.string(),
  // Reserved for response latency; intentionally always 0 in v0.1. Real wall-clock elapsed is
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

// Why a session became Restricted, journaled alongside the sticky flag (ADR-0027; doc 6 §7).
// `paste` and `ingestion` are caller-driven causes; `memory_out` is the back-door cause —
// a Dispatch read loaded an untrusted-source record into the session, with zero caller
// cooperation. The origin values KEEP their spellings: they name the CAUSE, not the verdict.
// `records` names what carried it in (the offending item/concept ids), so the review UI can
// say why a Trusted-looking session became Restricted.
// `sourcePath` is the absolute path of the outside file that caused the restriction (ingestion
// only — a paste/memory_out has no single path). It is the persisted-always-trust KEY (ADR-0027
// slice 4): the review pane's "approve & always trust this source" persists exactly this path, so
// the next session ingesting it opens Trusted. Optional — absent for paste/memory_out, where the
// pane offers only a session-scoped approve (there is no path to vouch for).
// `web` (G8) is a fourth caller-driven cause: a web search pulled untrusted outside content into the
// session to ground a lesson, so the same mechanism as ingestion applies (cap at T2 — rich scenes/charts
// still render since they are our trusted code drawing data; fresh T3 generation is review-gated). Like
// paste/memory_out it has no single `sourcePath` to vouch for, so it offers only a session-scoped approve.
export const RestrictionCause = z.object({
  origin: z.enum(["paste", "ingestion", "memory_out", "web"]),
  detail: z.string(),
  records: z.array(z.string()).optional(),
  sourcePath: z.string().optional(),
});
export type RestrictionCause = z.infer<typeof RestrictionCause>;

// The plain-English in-frame line the learner sees the moment a session becomes Restricted (ADR-0027
// slice 3: make restriction visible). Today restriction is INVISIBLE — a session silently caps the
// trust ladder and the learner never learns why a custom widget paused. This is the one sentence
// that fixes that DX bug, phrased per cause so the learner knows what brought it on. Returned here so
// the daemon (which pushes it as a transient `notice`) and its tests read one wording, not a literal
// each. NOT security copy — it explains the consequence ("custom widgets pause for your review"), not
// a guarantee; the real boundary is the human review of the generated source (ADR-0006/0019).
export function restrictionNotice(cause: RestrictionCause): string {
  const why =
    cause.origin === "ingestion"
      ? "This lesson is built from an outside source"
      : cause.origin === "paste"
        ? "You pasted in outside material"
        : cause.origin === "web"
          ? "This lesson pulled in content from a web search"
          : "This session loaded learner memory from an outside source";
  return `${why}, so any custom widget the tutor writes will pause for your review before it runs. (Restricted session — run  tuitor learn --trust <file>  to vouch for a source you trust.)`;
}

// Persisted always-trust is per-source-path (ADR-0027 owner decision: per-source-path, like VS Code
// per-folder trust). `trustSource`/`forgetTrustedSource` carry the path; `listTrustedSources` takes
// nothing. The path is the absolute file path the learner vouched for; the daemon stores it so the
// NEXT session that ingests the same path opens Trusted (no review prompts). Only the renderer caller
// may write the table — a malicious file must never be able to mark itself trusted (ADR-0027): trust
// is a human act, gated renderer-only at the route exactly like component promotion.
export const TrustSourceParams = z.object({ path: z.string().min(1) });
export type TrustSourceParams = z.infer<typeof TrustSourceParams>;

// One persisted always-trust row, returned by `listTrustedSources` (drives `tuitor trust --list`).
export const TrustedSource = z.object({ path: z.string(), trustedMs: z.number().int() });
export type TrustedSource = z.infer<typeof TrustedSource>;

// The large-paste heuristic (roadmap 01 taint plumbing; ADR-0020): a single input chunk this
// many characters or longer is treated as a candidate paste of outside material, prompting
// "treat as untrusted? [y/N]". An accident-prevention heuristic, not a security boundary — the
// real boundary is the learner's answer. The boundary is inclusive: a chunk of exactly this
// length triggers the prompt (pinned by a test). Shared here so the renderer and its tests read
// one constant, not a magic number each.
export const PASTE_HEURISTIC_CHARS = 200;

// Is `text` a large-paste candidate by the heuristic? Pure and clock-free; the prompt and the
// restrictSession call are the renderer's, the threshold is here.
export function isLargePaste(text: string, boundary = PASTE_HEURISTIC_CHARS): boolean {
  return text.length >= boundary;
}

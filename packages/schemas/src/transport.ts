import { z } from "zod";
import { Digest } from "./digest";
import { PROTOCOL_VERSION, Refusal } from "./dispatch";

// The socket transport (ADR-0003): tuitord owns all state; the renderer, the agent loop,
// and the CLI are clients over a Unix socket, every call riding the Dispatch envelope. This
// module is the wire vocabulary that wraps Dispatch: the framing is NDJSON (one JSON object
// per line, '\n'-terminated — chosen over length-prefix for greppable, line-diffable
// Journal-adjacent debugging), and every connection opens with a protocol-version handshake.
//
// The first frame a client sends is a Hello; the daemon answers Welcome or a Handshake
// refusal then disconnects. A version mismatch is a clean, structured refusal, never a
// crash — the same posture as a Dispatch Refusal. After a successful handshake the
// connection carries Dispatch envelopes (request frames in, response frames out) until
// either side closes.

export const Hello = z.object({
  kind: z.literal("hello"),
  protocolVersion: z.number().int(),
});
export type Hello = z.infer<typeof Hello>;

export const Welcome = z.object({
  kind: z.literal("welcome"),
  protocolVersion: z.literal(PROTOCOL_VERSION),
});
export type Welcome = z.infer<typeof Welcome>;

// The handshake's refusal frame. A version mismatch, a malformed Hello, or any frame sent
// before the Hello produces this, carrying the daemon's own version so the client can
// report the gap; the daemon disconnects immediately after.
export const HandshakeRefusal = z.object({
  kind: z.literal("handshake_refusal"),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  refusal: Refusal,
});
export type HandshakeRefusal = z.infer<typeof HandshakeRefusal>;

export const HandshakeReply = z.discriminatedUnion("kind", [Welcome, HandshakeRefusal]);
export type HandshakeReply = z.infer<typeof HandshakeReply>;

// The largest single NDJSON frame the daemon will buffer before refusing the connection.
// A frame this big is either a bug or hostile; the cap keeps one client from exhausting the
// daemon's memory and is asserted by the oversized-frame test.
export const MAX_FRAME_BYTES = 1 << 20; // 1 MiB

// Digest delivery over the socket (doc 6 §4; ADR-0017). After the handshake, a client that
// wants to be woken — today only `tuitor-agent` — sends a Subscribe frame naming its session.
// The daemon then pushes a DigestPush frame down that same connection each time the session's
// EventDigest produces a Digest (long-poll/push, the doc's words). These push frames are
// distinguished from Dispatch responses on the wire by their `kind` discriminator — a Dispatch
// response carries no `kind`. A review session (Conductor, no agent) simply never subscribes,
// so its Digests have no subscriber and are dropped, which is correct (doc 6 §8 decision 5).

export const Subscribe = z.object({
  kind: z.literal("subscribe"),
  session: z.string(),
});
export type Subscribe = z.infer<typeof Subscribe>;

// One Digest pushed to a subscribed client. `kind` lets the client demultiplex it from the
// Dispatch responses arriving on the same connection.
export const DigestPush = z.object({
  kind: z.literal("digest"),
  digest: Digest,
});
export type DigestPush = z.infer<typeof DigestPush>;

import { z } from "zod";
import { Digest } from "./digest";
import { PROTOCOL_VERSION, Refusal } from "./dispatch";
import { LevelChange, TrackState } from "./turn";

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
  // When this daemon process started (additive; older daemons omit it). The client compares this
  // against the newest mtime of the daemon's own source to catch the stale-daemon-after-upgrade
  // trap: tuitord persists across CLI runs, so a daemon started before you pulled/edited daemon
  // code keeps serving the OLD behavior with no other visible signal (live finding: a lesson
  // replayed a long-fixed refusal loop against a day-old daemon). Protocol version cannot catch
  // this — the wire format rarely changes while the behavior behind it changes constantly.
  startedAtMs: z.number().int().nonnegative().optional(),
});
export type Welcome = z.infer<typeof Welcome>;

// The handshake's refusal frame. A version mismatch, a malformed Hello, or any frame sent
// before the Hello produces this, carrying the daemon's own version so the client can
// report the gap; the daemon disconnects immediately after. Any version parses here: an older daemon
// that still runs after an update sends its own.
export const HandshakeRefusal = z.object({
  kind: z.literal("handshake_refusal"),
  protocolVersion: z.number().int(),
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
// response carries no `kind`. A review session (no agent) simply never subscribes, so its Digests
// have no subscriber and are dropped, which is correct.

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

// The live-screen channel — a SECOND push topic on the same connection, mirroring the Digest sink. A
// live renderer sends a SubscribeLive frame naming its session; the daemon then pushes a LivePush each
// time something the screen shows changes. These are delivery, never a source of truth: the screen
// pulls the Track's state from the record when it opens, and the daemon stays authoritative. A session
// with no live renderer (review) never subscribes, so its pushes are dropped, which is correct.

export const SubscribeLive = z.object({
  kind: z.literal("subscribe_live"),
  session: z.string(),
});
export type SubscribeLive = z.infer<typeof SubscribeLive>;

// One push to the live screen, discriminated on `type`.
export const LiveOp = z.discriminatedUnion("type", [
  // The Socratic loop's state after a tutor turn or a recorded answer: the renderer prints the newest
  // exchange and `changes`, and redraws the skill map.
  z.object({ type: z.literal("track"), state: TrackState, changes: z.array(LevelChange) }),
  // An in-frame system line — today the agent supervisor giving up after a crash loop, so the frame
  // shows an error instead of an eternal "thinking…".
  z.object({ type: z.literal("notice"), level: z.enum(["error", "info"]), text: z.string() }),
  // A message from the tutor that is not a turn: the answer in an `ask` session, or why a turn failed.
  // The agent forwards it (agentText); the renderer prints it as a `tutor ›` line.
  z.object({ type: z.literal("text"), text: z.string() }),
  // The session's usage so far, after each model call: the status bar shows it. Cost shown only when an
  // adapter priced the turn.
  z.object({ type: z.literal("usage"), totalTokens: z.number(), costUsd: z.number().optional() }),
  // Ephemeral streaming preview tokens while the tutor is generating (NEVER journaled to SQLite).
  // Cleared automatically when the authoritative `track` or `text` op lands, or on `stream_reset`.
  z.object({
    type: z.literal("stream_delta"),
    streamId: z.string().min(1),
    channel: z.enum(["explain", "text"]),
    delta: z.string(),
  }),
  // Clear an uncommitted streaming preview (e.g., if the Registrar refused a turn and the agent retries).
  z.object({ type: z.literal("stream_reset"), streamId: z.string().min(1) }),
  // Ephemeral phase/tool status while the tutor is working (e.g., "Building diagram…", "Grading…").
  z.object({ type: z.literal("tool_status"), label: z.string().min(1) }),
]);
export type LiveOp = z.infer<typeof LiveOp>;

// One live op pushed to a live-subscribed client. `kind` demultiplexes it from the Digest pushes and
// the Dispatch responses arriving on the same connection.
export const LivePush = z.object({
  kind: z.literal("live"),
  op: LiveOp,
});
export type LivePush = z.infer<typeof LivePush>;

import { z } from "zod";
import { MountArtifact } from "./canvas";
import { Placement } from "./common";
import { Digest } from "./digest";
import { PROTOCOL_VERSION, Refusal } from "./dispatch";
import { ScenePatch } from "./scene";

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

// Canvas-push channel (live-session loop design §1) — a SECOND push topic on the same
// connection, mirroring the Digest sink. A live renderer that wants the daemon to stream
// Canvas mutations sends a SubscribeCanvas frame naming its session; the daemon then pushes a
// CanvasUpdate each time an authoritative Canvas-mutating route (mount/patch/unmount/
// advanceStep) commits. These are DELIVERY of already-journaled calls, never a new source of
// truth — the daemon stays authoritative. On subscribe the daemon first replays the session's
// current mounts (late attach / warm resume), then streams deltas. A review session never
// subscribes, so its mutations have no canvas subscriber and are dropped, which is correct.

export const SubscribeCanvas = z.object({
  kind: z.literal("subscribe_canvas"),
  session: z.string(),
});
export type SubscribeCanvas = z.infer<typeof SubscribeCanvas>;

// One Canvas mutation, the delivery form of a committed route result. Discriminated on `type`
// so appended ops are additive and an unknown type fails parse. Each op names the `handle` it
// targets and carries exactly what the renderer needs to re-drive the call against its Shell:
// mount the full re-mountable Artifact + Placement, patch the JSON-Patch against the scene,
// unmount the handle, step the scene's folded position. The op shapes deliberately mirror the
// Dispatch route inputs (reusing MountArtifact/Placement/ScenePatch) so the renderer applies
// them with the same machinery the daemon journaled.
export const CanvasOp = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mount"),
    handle: z.string(),
    artifact: MountArtifact,
    placement: Placement,
    // Scene-only: the step the mount is folded to, so a late-attach/warm-resume snapshot re-mounts a
    // walked Scene at its authoritative position (MountState.step), not its base (-1). Optional and
    // additive — a fresh mount and every non-Scene mount carry no step.
    step: z.number().int().min(-1).optional(),
  }),
  z.object({ type: z.literal("patch"), handle: z.string(), patch: ScenePatch }),
  z.object({ type: z.literal("unmount"), handle: z.string() }),
  z.object({ type: z.literal("step"), handle: z.string(), step: z.number().int().min(-1) }),
  // A TRANSIENT in-frame notice — daemon-instance chrome, not Canvas state (carries no `handle`, is
  // never stored in the mounts, never replayed into a late-attach snapshot). The daemon pushes one
  // straight to the live canvas sink when something the renderer must see happens off the mount path
  // — today: the agent supervisor giving up after a crash loop, so the frame shows an error instead
  // of an eternal "thinking…". The renderer clears the thinking line and shows it as a system line.
  z.object({
    type: z.literal("notice"),
    level: z.enum(["error", "info"]),
    text: z.string(),
  }),
  // A TRANSIENT reasoning trace — the model's live thinking, folded under the same "thinking…" line as
  // dim, bounded chrome (THINKING-TRACES). Like `notice` it carries no `handle`, is never stored in the
  // mounts, and is never replayed into a late-attach snapshot: the agent process forwards the model's
  // throttled thinking text and the daemon pushes it STRAIGHT to the live canvas sink (never via
  // canvasOpFor, never journaled). Reasoning traces are non-deterministic model output — rendered, never
  // stored or egressed beyond the LLM call that produced them (local-first). Cleared on the next mount /
  // setThinking(false), so it shares the thinking line's lifecycle and never leaks.
  z.object({ type: z.literal("trace"), text: z.string() }),
]);
export type CanvasOp = z.infer<typeof CanvasOp>;

// One Canvas mutation pushed to a canvas-subscribed client. `kind` demultiplexes it from the
// Digest pushes and the Dispatch responses arriving on the same connection.
export const CanvasUpdate = z.object({
  kind: z.literal("canvas_update"),
  op: CanvasOp,
});
export type CanvasUpdate = z.infer<typeof CanvasUpdate>;

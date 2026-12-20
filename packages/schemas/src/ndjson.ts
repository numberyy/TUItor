import type { Socket } from "bun";
import { MAX_FRAME_BYTES } from "./transport";

// Shared NDJSON framing for the socket transport (ADR-0003). The daemon server, the agent
// client, and the CLI client all speak the same wire format — one JSON object per line,
// '\n'-terminated — so the line-splitting and the backpressure-aware write live here once
// instead of being re-implemented (divergently) in three places. This module has no deps
// beyond bun's Socket type and the frame cap, so it sits cleanly in @tuitor/schemas, which
// every transport peer already depends on.

// Incremental NDJSON decoder. Feed it raw chunks; it accumulates a buffer and hands back the
// complete lines (blank lines skipped). `overCap` reports when the pending buffer has grown
// past MAX_FRAME_BYTES without a frame boundary — the daemon uses it to refuse a hostile or
// runaway frame rather than buffer unboundedly; clients that trust the local daemon may
// ignore it. The cap is measured in UTF-8 bytes (Buffer.byteLength), matching the documented
// byte cap, not UTF-16 code units.
export class FrameBuffer {
  private buffer = "";
  // One decoder for the whole connection, because a chunk can end inside a character.
  private readonly decoder = new TextDecoder();

  // Append a chunk and drain every complete line. Returns the lines in arrival order.
  push(chunk: Uint8Array): string[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const lines: string[] = [];
    let nl = this.buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim().length > 0) lines.push(line);
      nl = this.buffer.indexOf("\n");
    }
    return lines;
  }

  // True when the pending (unterminated) remainder is over the byte cap — a frame this large
  // with no newline in sight is hostile or a bug. Checked after push() so the daemon can
  // refuse before the buffer grows further.
  overCap(): boolean {
    return Buffer.byteLength(this.buffer, "utf8") > MAX_FRAME_BYTES && !this.buffer.includes("\n");
  }
}

// A per-socket NDJSON writer that respects backpressure. Bun's Socket.write is unbuffered and
// non-blocking: it returns the number of bytes it accepted, which under backpressure is less
// than the input — the unwritten tail is the caller's responsibility, not queued by Bun. This
// writer buffers the remainder and flushes it on the socket's `drain` callback, so a large
// frame is never silently truncated mid-line (which would corrupt framing for the peer). Wire
// the socket's `drain` handler to call `flush(socket)`.
export class FrameWriter<T = unknown> {
  // The unflushed tail, held as UTF-8 bytes. socket.write returns bytes accepted, so the
  // remainder must be sliced in bytes, not UTF-16 code units, or a partial multibyte frame
  // would be re-sent corrupted.
  private outbox = new Uint8Array(0);

  // Frame a value as one NDJSON line and write as much as the socket will accept now; buffer
  // the rest for the next drain.
  write(socket: Socket<T>, value: unknown): void {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
    this.outbox = this.outbox.length === 0 ? bytes : Buffer.concat([this.outbox, bytes]);
    this.flush(socket);
  }

  // Push any buffered bytes the socket can now accept. Call from the socket's `drain` handler.
  flush(socket: Socket<T>): void {
    if (this.outbox.length === 0) return;
    const wrote = socket.write(this.outbox);
    if (wrote > 0) this.outbox = this.outbox.subarray(wrote);
  }
}

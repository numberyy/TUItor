import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FrameBuffer } from "@tuitor/schemas";
import { connect, type Socket } from "bun";
import type { DaemonRunHandle } from "../src/main";
import { resolvePaths } from "../src/paths";

// Test scaffolding for the socket front: stand up a real tuitord against a throwaway temp
// dir, and a tiny NDJSON client to drive it. Spawning a daemon is cheap (it is just a
// process), so the tests use the real thing — no socket mock. Every temp dir is unique, so
// concurrent test files never collide and nothing leaks to the user's real XDG data dir.

export function tempEnv(): { env: Record<string, string | undefined>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "tuitor-test-"));
  return { env: { ...process.env, TUITOR_DATA_DIR: dir }, dir };
}

export function cleanup(handle: DaemonRunHandle, dir: string): Promise<void> {
  return handle.stop().finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

export function socketPathOf(env: Record<string, string | undefined>): string {
  return resolvePaths(env).socketPath;
}

// A raw NDJSON client: it does not understand Hello/Dispatch — it just sends lines and
// surfaces frames — so a test can send garbage, truncated, or out-of-order bytes the typed
// CLI client would never produce, and assert the daemon refuses cleanly.
export type RawClient = {
  socket: Socket<RawState>;
  // Await the next complete frame (parsed JSON). Resolves in frame order.
  next: () => Promise<unknown>;
  // Send a raw string verbatim — the test controls framing (or breaks it on purpose).
  sendRaw: (bytes: string) => void;
  // Send one value as a proper NDJSON frame.
  send: (value: unknown) => void;
  close: () => void;
  closed: () => boolean;
};

type RawState = {
  buffer: FrameBuffer;
  frames: unknown[];
  waiters: ((v: unknown) => void)[];
  isClosed: boolean;
  // Bytes not yet accepted by the socket (backpressure). Flushed on `drain`. A single
  // socket.write can accept far less than a 1 MiB payload, so the helper must drive the
  // remainder itself or an oversized-frame test never reaches the daemon's cap.
  outbox: Buffer;
};

export async function rawConnect(socketPath: string): Promise<RawClient> {
  const socket = await connect<RawState>({
    unix: socketPath,
    socket: {
      open(s) {
        s.data = {
          buffer: new FrameBuffer(),
          frames: [],
          waiters: [],
          isClosed: false,
          outbox: Buffer.alloc(0),
        };
      },
      drain(s) {
        flush(s);
      },
      data(s, chunk) {
        for (const line of s.data.buffer.push(chunk)) {
          const value = JSON.parse(line);
          const w = s.data.waiters.shift();
          if (w) w(value);
          else s.data.frames.push(value);
        }
      },
      close(s) {
        s.data.isClosed = true;
      },
      error(s) {
        s.data.isClosed = true;
      },
    },
  });

  function flush(s: Socket<RawState>): void {
    if (s.data.outbox.length === 0) return;
    const wrote = s.write(s.data.outbox);
    if (wrote > 0) s.data.outbox = s.data.outbox.subarray(wrote);
  }

  function sendRaw(bytes: string): void {
    socket.data.outbox = Buffer.concat([socket.data.outbox, Buffer.from(bytes)]);
    flush(socket);
  }

  return {
    socket,
    next() {
      const ready = socket.data.frames.shift();
      if (ready !== undefined) return Promise.resolve(ready);
      return new Promise((resolve) => socket.data.waiters.push(resolve));
    },
    sendRaw,
    send(value) {
      sendRaw(`${JSON.stringify(value)}\n`);
    },
    close() {
      socket.end();
    },
    closed() {
      return socket.data.isClosed || socket.readyState <= 0;
    },
  };
}

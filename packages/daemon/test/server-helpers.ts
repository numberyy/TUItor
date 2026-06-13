import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "bun";
import { type DaemonRunHandle, runDaemon } from "../src/main";
import { resolvePaths } from "../src/paths";

// Test scaffolding for the socket front: stand up a real tuitord against a throwaway temp
// dir, and a tiny NDJSON client to drive it. Spawning a daemon is cheap (it is just a
// process), so the tests use the real thing — no socket mock. Every temp dir is unique, so
// concurrent test files never collide and nothing leaks to the user's real XDG data dir.

export function tempEnv(): { env: Record<string, string | undefined>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "tuitor-test-"));
  return { env: { ...process.env, TUITOR_DATA_DIR: dir }, dir };
}

export async function startDaemon(
  env: Record<string, string | undefined>,
): Promise<DaemonRunHandle> {
  return runDaemon(env);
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
  // How many complete frames have arrived but not yet been consumed by next(). Lets a test
  // assert "nothing arrived" without registering a dangling waiter that a later frame would
  // wrongly resolve.
  pending: () => number;
  // Send a raw string verbatim — the test controls framing (or breaks it on purpose).
  sendRaw: (bytes: string) => void;
  // Send one value as a proper NDJSON frame.
  send: (value: unknown) => void;
  close: () => void;
  closed: () => boolean;
};

type RawState = {
  buffer: string;
  frames: unknown[];
  waiters: ((v: unknown) => void)[];
  isClosed: boolean;
  // Bytes not yet accepted by the socket (backpressure). Flushed on `drain`. A single
  // socket.write can accept far less than a 1 MiB payload, so the helper must drive the
  // remainder itself or an oversized-frame test never reaches the daemon's cap.
  outbox: string;
};

export async function rawConnect(socketPath: string): Promise<RawClient> {
  const socket = await connect<RawState>({
    unix: socketPath,
    socket: {
      open(s) {
        s.data = { buffer: "", frames: [], waiters: [], isClosed: false, outbox: "" };
      },
      drain(s) {
        flush(s);
      },
      data(s, chunk) {
        s.data.buffer += chunk.toString("utf8");
        let nl = s.data.buffer.indexOf("\n");
        while (nl !== -1) {
          const line = s.data.buffer.slice(0, nl);
          s.data.buffer = s.data.buffer.slice(nl + 1);
          if (line.trim().length > 0) {
            const value = JSON.parse(line);
            const w = s.data.waiters.shift();
            if (w) w(value);
            else s.data.frames.push(value);
          }
          nl = s.data.buffer.indexOf("\n");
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
    if (wrote > 0) s.data.outbox = s.data.outbox.slice(wrote);
  }

  return {
    socket,
    next() {
      const ready = socket.data.frames.shift();
      if (ready !== undefined) return Promise.resolve(ready);
      return new Promise((resolve) => socket.data.waiters.push(resolve));
    },
    pending() {
      return socket.data.frames.length;
    },
    sendRaw(bytes) {
      socket.data.outbox += bytes;
      flush(socket);
    },
    send(value) {
      socket.data.outbox += `${JSON.stringify(value)}\n`;
      flush(socket);
    },
    close() {
      socket.end();
    },
    closed() {
      return socket.data.isClosed || socket.readyState <= 0;
    },
  };
}

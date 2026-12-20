import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect } from "bun";

// Where tuitord keeps its store and socket, and the two checks that need only those paths: is a daemon
// serving the socket, and which pid did it record. The CLI loads this module alone, not the daemon.
// Local-first: everything lives under the user's
// XDG data dir ($XDG_DATA_HOME/tuitor, default ~/.local/share/tuitor). TUITOR_DATA_DIR
// overrides the whole tree — the seam the tests use to get a throwaway dir per daemon, with
// no wall-clock or shared-state coupling between runs.
//
// The runtime dir (socket, pid, and the log of the daemon's stderr) is its own 0700 directory so the socket's parent enforces
// the uid boundary even on a kernel/Bun build that never exposes SO_PEERCRED (see the
// daemon README honesty note). It defaults under the data dir so a single override relocates
// both store and socket together.

export type DaemonPaths = {
  dataDir: string;
  dbPath: string;
  runtimeDir: string;
  socketPath: string;
  pidPath: string;
  logPath: string;
};

export function resolvePaths(env: Record<string, string | undefined> = process.env): DaemonPaths {
  const dataDir =
    env.TUITOR_DATA_DIR ?? join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "tuitor");
  const runtimeDir = join(dataDir, "run");
  return {
    dataDir,
    dbPath: join(dataDir, "tuitor.db"),
    runtimeDir,
    socketPath: join(runtimeDir, "tuitord.sock"),
    pidPath: join(runtimeDir, "tuitord.pid"),
    logPath: join(runtimeDir, "tuitord.log"),
  };
}

// Is a daemon already serving this socket? A live socket answers a connect; a stale one
// (left by a crashed daemon) refuses with ENOENT/ECONNREFUSED. We only connect-probe, never
// handshake here — readiness is "the socket accepts a connection".
export async function probeLive(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  try {
    const sock = await connect({
      unix: socketPath,
      socket: { data() {}, open() {}, close() {}, error() {} },
    });
    sock.end();
    return true;
  } catch {
    return false;
  }
}

// Read the pid a running daemon recorded, or null if none. Used by the CLI to report status
// and by tests to assert a single daemon won an auto-spawn race.
export function readPid(pidPath: string): number | null {
  try {
    const raw = readFileSync(pidPath, "utf8").trim();
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

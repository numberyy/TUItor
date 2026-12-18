import { homedir } from "node:os";
import { join } from "node:path";

// Where tuitord keeps its store and socket. Local-first: everything lives under the user's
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

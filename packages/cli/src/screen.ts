import { type CliRenderer, createCliRenderer, getTreeSitterClient } from "@opentui/core";
import {
  KEEP_RECORDINGS,
  type RecorderClock,
  recordingsDir,
  SessionRecorder,
  teeStream,
} from "@tuitor/renderer";
import type { Conn } from "./client";

// The renderers that own the terminal, one at a time: opentui refuses a second renderer until the first
// has closed, and the terminal is restored only then. So every screen here is done when it is closed,
// not when it is destroyed.

// Run one full-screen picker (home, the skill map) on its own renderer.
export async function onScreen<T>(pick: (renderer: CliRenderer) => Promise<T>): Promise<T> {
  const renderer = await createCliRenderer({ exitOnCtrlC: false });
  try {
    return await pick(renderer);
  } finally {
    renderer.destroy();
    await renderer.closed;
  }
}

export type ScreenDeps = {
  // The terminal renderer factory, injected so the integration test stands a createTestRenderer in
  // for the real createCliRenderer (no real terminal). Defaults to the real one.
  makeRenderer?: typeof createCliRenderer;
  // The asciinema recording seam. The session's terminal output is teed into a `<session>.cast` under
  // recordings/ — purely observational, never touching Dispatch/Journal (recording.ts). `out` is the
  // real terminal stream the renderer writes to AND the recorder mirrors (defaults to process.stdout);
  // `recordingClock` stamps the cast's wall-clock intervals (defaults to Date.now — a cast is "what the
  // terminal saw, when", the one deliberate wall-clock read, ADR-0010 untouched since a cast never
  // re-drives anything); `recordingsRoot` overrides the recordings dir (defaults to the daemon data
  // dir's recordings/). Set `record:false` to disable — present-and-on is the live default.
  record?: boolean;
  out?: NodeJS.WriteStream;
  recordingClock?: RecorderClock;
  recordingsRoot?: string;
};

// The renderer of a Session (a lesson or a review), recorded. The recorder comes FIRST: opentui takes
// its stdout stream at construction, so the tee must exist by then. `closed` settles when the terminal
// is restored and the cast, which then holds the renderer's last bytes, is on disk.
export async function sessionScreen(
  conn: Conn,
  session: string,
  deps: ScreenDeps,
): Promise<{ renderer: CliRenderer; closed: Promise<void> }> {
  const make = async (stdout: NodeJS.WriteStream): Promise<CliRenderer> => {
    const renderer = await (deps.makeRenderer ?? createCliRenderer)({ exitOnCtrlC: false, stdout });
    // The parser that colors code (renderer code.ts) makes a folder for its files: with ours, not in
    // a data dir of its own.
    await getTreeSitterClient().setDataPath(conn.paths.dataDir);
    return renderer;
  };
  const out = deps.out ?? process.stdout;
  if (deps.record === false) {
    const renderer = await make(out);
    return { renderer, closed: renderer.closed };
  }
  const recorder = new SessionRecorder(
    deps.recordingsRoot ?? recordingsDir(conn.paths.dataDir),
    session,
    out.columns ?? 80,
    out.rows ?? 24,
    deps.recordingClock ?? Date.now,
    KEEP_RECORDINGS,
  );
  const renderer = await make(teeStream(out, recorder));
  // opentui follows the terminal's size only when its stdout is process.stdout itself, not a tee.
  const onResize = (): void => {
    recorder.resize(out.columns, out.rows);
    renderer.requestResize(out.columns, out.rows);
  };
  out.on("resize", onResize);
  const closed = renderer.closed.finally(() => {
    out.off("resize", onResize);
    recorder.close();
  });
  return { renderer, closed };
}

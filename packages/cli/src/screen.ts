import { type CliRenderer, createCliRenderer, getTreeSitterClient } from "@opentui/core";
import { KEEP_RECORDINGS, recordingsDir, SessionRecorder, teeStream } from "@tuitor/renderer";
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

// The renderer of a Session (a lesson or a review), recorded: the session's terminal output is teed
// into a `<session>.cast` under recordings/ (recording.ts). The recorder comes FIRST: opentui takes its
// stdout stream at construction, so the tee must exist by then. `closed` settles when the terminal is
// restored and the cast, which then holds the renderer's last bytes, is on disk.
export async function sessionScreen(
  conn: Conn,
  session: string,
): Promise<{ renderer: CliRenderer; closed: Promise<void> }> {
  const out = process.stdout;
  const recorder = new SessionRecorder(
    recordingsDir(conn.paths.dataDir),
    session,
    out.columns ?? 80,
    out.rows ?? 24,
    Date.now,
    KEEP_RECORDINGS,
  );
  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    stdout: teeStream(out, recorder),
    // A picture goes to the terminal again each time that a scroll changes its visible part.
    kittyImageTransport: "zlib",
  });
  // Each picture on the screen listens to the renderer. With more than 10 listeners, the runtime would
  // print a warning over the lesson.
  renderer.setMaxListeners(0);
  // The parser that colors code (renderer code.ts) makes a folder for its files: with ours, not in
  // a data dir of its own.
  await getTreeSitterClient().setDataPath(conn.paths.dataDir);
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

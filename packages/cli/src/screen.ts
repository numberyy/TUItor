import { type CliRenderer, createCliRenderer, getTreeSitterClient } from "@opentui/core";
import type { Conn } from "./client";
import { needTerminal } from "./flow";

// The renderers that own the terminal, one at a time: opentui refuses a second renderer until the first
// has closed, and the terminal is restored only then. So every screen here is done when it is closed,
// not when it is destroyed.

// Run one full-screen picker (home, the skill map) on its own renderer.
export async function onScreen<T>(pick: (renderer: CliRenderer) => Promise<T>): Promise<T> {
  needTerminal();
  const renderer = await createCliRenderer({ exitOnCtrlC: false });
  try {
    return await pick(renderer);
  } finally {
    renderer.destroy();
    await renderer.closed;
  }
}

// The renderer of a Session (a lesson or a review). `closed` settles when the terminal is restored.
export async function sessionScreen(
  conn: Conn,
): Promise<{ renderer: CliRenderer; closed: Promise<void> }> {
  needTerminal();
  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    // A picture goes to the terminal again each time that a scroll changes its visible part.
    kittyImageTransport: "zlib",
  });
  // Each picture on the screen listens to the renderer. With more than 10 listeners, the runtime would
  // print a warning over the lesson.
  renderer.setMaxListeners(0);
  // The parser that colors code (renderer code.ts) makes a folder for its files: with ours, not in
  // a data dir of its own.
  await getTreeSitterClient().setDataPath(conn.paths.dataDir);
  return { renderer, closed: renderer.closed };
}

import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { recordingsDir } from "@tuitor/renderer";
import { connectOrSpawn, disconnect } from "../src/client";
import { startLiveSession } from "../src/live";
import { reapDaemonsForDataDir } from "./daemon-reap";

// The asciinema recording tee, attached end-to-end (P1-8). The audit found the tee was BUILT and
// unit-tested (recording.test.ts) but never ATTACHED — live.ts constructed the renderer with no stdout
// tee, so no real session ever wrote a .cast. This proves the wire: startLiveSession constructs a
// SessionRecorder + teeStream, passes the tee as the renderer's stdout, and close() on stop() flushes a
// real <session>.cast under recordings/. Token-free and terminal-free: the renderer factory is stubbed to
// flush a frame through the injected stdout (the tee), and the recorder clock is injected for an exact cast.

const SESSION = "rec-it-sess";

let daemon: DaemonRunHandle;
let dir: string;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-cli-rec-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});

afterEach(async () => {
  await daemon.stop();
  await reapDaemonsForDataDir(dir);
  rmSync(dir, { recursive: true, force: true });
}, 15_000);

test("a live session writes a <session>.cast under recordings/ via the attached stdout tee", async () => {
  const conn = await connectOrSpawn(env);
  let t = 1_000_000;
  const clock = () => (t += 1000);

  // A deterministic recorder clock (the cast's wall-clock seam) and a fake terminal stream the tee
  // forwards to AND mirrors into the cast — the renderer factory flushes a frame through the injected
  // stdout (the tee), exactly the path opentui's CliRenderer takes (stdout at construction).
  let recT = 1_700_000_000_000;
  const recordingClock = () => recT;
  const forwarded: string[] = [];
  const out = Object.assign(new EventEmitter(), {
    write: (chunk: string | Uint8Array) => {
      forwarded.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    },
    columns: 70,
    rows: 22,
    isTTY: true,
  }) as unknown as NodeJS.WriteStream;

  const setup = await createTestRenderer({ width: 70, height: 22 });
  const live = await startLiveSession(conn, SESSION, {
    clock,
    makeRenderer: async (config) => {
      // The renderer flushes a frame through the injected stdout (the tee). The tee forwards it to `out`
      // and mirrors it into the recorder; advancing the recorder clock between writes makes the cast's
      // delta interval exact.
      config?.stdout?.write("\x1b[Hframe-1");
      recT += 1000;
      config?.stdout?.write("frame-2");
      return setup.renderer;
    },
    mode: "alternate-screen",
    out,
    recordingClock,
    recordingsRoot: recordingsDir(dir),
  });

  // The tee forwarded the bytes to the real stream unchanged (it is invisible to the renderer's output).
  expect(forwarded).toEqual(["\x1b[Hframe-1", "frame-2"]);

  // The terminal's resize reaches the renderer, which sees only the tee, and the cast.
  const resized = new Promise((resolve) => setup.renderer.once("resize", resolve));
  Object.assign(out, { columns: 100, rows: 30 });
  out.emit("resize");
  await resized;
  expect([setup.renderer.width, setup.renderer.height]).toEqual([100, 30]);

  live.stop();
  await live.done;
  expect(out.listenerCount("resize")).toBe(0);
  disconnect(conn);

  // The cast file exists under recordings/ and carries the asciicast v3 header + one [interval,"o",data]
  // event per flushed chunk — a real session wrote a real .cast.
  const recDir = recordingsDir(dir);
  const casts = readdirSync(recDir).filter((f) => f.endsWith(".cast"));
  expect(casts).toContain(`${SESSION}.cast`);
  const lines = readFileSync(join(recDir, `${SESSION}.cast`), "utf8")
    .trim()
    .split("\n");
  const header = JSON.parse(lines[0] ?? "") as {
    version: number;
    term: { cols: number; rows: number };
  };
  expect(header.version).toBe(3);
  expect(header.term).toEqual({ cols: 70, rows: 22 });
  expect(JSON.parse(lines[1] ?? "")).toEqual([0, "o", "\x1b[Hframe-1"]);
  expect(JSON.parse(lines[2] ?? "")).toEqual([1, "o", "frame-2"]);
  expect(JSON.parse(lines[3] ?? "")).toEqual([0, "r", "100x30"]);
});

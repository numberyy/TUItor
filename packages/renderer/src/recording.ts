import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Session recording (v0.2; prerequisites "asciinema"): a renderer-side PASSIVE tee of the bytes
// the renderer flushes to the terminal, written as an asciicast v3 cast file. It is purely
// observational — it never touches Dispatch, the Journal, or replay. Wall-clock intervals are
// inherent to the asciicast format (a cast is "what the terminal saw, when"), so this is the one
// place a wall clock is read on purpose, and it is a CLIENT process, not daemon logic: a cast
// never re-drives anything, so its timing can never make replay flap (ADR-0010 untouched).
//
// asciicast v3 (the format essentials we emit): a header line — a JSON object
//   { "version": 3, "term": { "cols", "rows" }, "timestamp" } — followed by one JSON array per
// event: [interval, code, data]. `interval` is the time in SECONDS since the PREVIOUS event (a
// delta, not an absolute offset — the v3 change from v2); `code` is "o" for terminal output,
// with the raw bytes the terminal received as `data`, or "r" for a resize, with "COLSxROWS".

export type CastHeader = {
  version: 3;
  term: { cols: number; rows: number };
  timestamp: number;
};

// The timer seam: milliseconds since some fixed origin. Real recording passes Date.now; tests
// inject a deterministic counter so the encoded intervals are exact and the golden cast is stable
// (no wall-clock read enters an assertion).
export type RecorderClock = () => number;

// One asciicast v3 writer. It is fed raw output chunks (the bytes the renderer flushed) and a
// timestamp per chunk; it serializes the header once and an event line per chunk. The writer is
// sink-agnostic: it hands each serialized line to `emit`, so a file recorder, an in-memory test
// recorder, and a rotating recorder all reuse the same encoding. Intervals are computed against
// the previous event's timestamp (the header timestamp seeds the first interval).
export class AsciicastWriter {
  private lastMs: number;
  private headerWritten = false;

  constructor(
    private readonly header: CastHeader,
    private readonly emit: (line: string) => void,
  ) {
    // The first event's interval is measured from the header timestamp (the recording's t0), so a
    // chunk that arrives at the same instant as the header encodes interval 0.
    this.lastMs = header.timestamp * 1000;
  }

  // Emit the header line. Called once, lazily, before the first event — so a recording with no
  // output still produces a valid (header-only) cast.
  private ensureHeader(): void {
    if (this.headerWritten) return;
    this.headerWritten = true;
    this.emit(JSON.stringify(this.header));
  }

  // Record one output chunk at `nowMs`. The interval is the delta from the previous event in
  // SECONDS (asciicast v3), clamped at 0 so a non-monotonic clock can never write a negative
  // interval (it would corrupt the cast). The data is the raw chunk; JSON.stringify handles the
  // control-byte and unicode escaping the format requires.
  output(data: string, nowMs: number): void {
    this.event("o", data, nowMs);
  }

  // Record the terminal's new size, so a player lays out the output after it the same way.
  resize(cols: number, rows: number, nowMs: number): void {
    this.event("r", `${cols}x${rows}`, nowMs);
  }

  private event(code: "o" | "r", data: string, nowMs: number): void {
    this.ensureHeader();
    const interval = Math.max(0, (nowMs - this.lastMs) / 1000);
    this.lastMs = nowMs;
    this.emit(JSON.stringify([interval, code, data]));
  }

  // Flush a header-only cast even if no output was ever recorded (a session that drew nothing).
  finalizeEmpty(): void {
    this.ensureHeader();
  }
}

// The recordings directory under the daemon data dir (paths.ts pattern). The recorder is
// renderer-side, but the files live in the same data tree as the Journal so a session's cast sits
// beside its recording. The renderer owns these files: the daemon never deletes them (it does not
// own them — an honest asymmetry, see rotation below).
export function recordingsDir(dataDir: string): string {
  return join(dataDir, "recordings");
}

// A live session recorder: an AsciicastWriter backed by an append-only file under recordings/,
// named by session id. It is the passive tee's sink. Closing it flushes a header-only cast if the
// session produced no output, then rotates the directory to the last N casts.
export class SessionRecorder {
  private readonly writer: AsciicastWriter;
  private readonly path: string;
  private buffer = "";

  constructor(
    private readonly dir: string,
    session: string,
    cols: number,
    rows: number,
    private readonly clock: RecorderClock,
    private readonly keep: number,
  ) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, `${session}.cast`);
    // The header timestamp is the recording's wall-clock start, in whole seconds (asciicast
    // convention). Buffered in memory and written on close — a cast is small (one session of
    // terminal bytes) and the renderer process owns its own lifecycle, so an in-memory buffer
    // flushed once is simpler and avoids per-chunk fs churn on the render hot path.
    const timestamp = Math.floor(this.clock() / 1000);
    this.writer = new AsciicastWriter({ version: 3, term: { cols, rows }, timestamp }, (line) => {
      this.buffer += `${line}\n`;
    });
  }

  // Feed one flushed output chunk into the cast at the current wall-clock instant.
  record(data: string): void {
    this.writer.output(data, this.clock());
  }

  resize(cols: number, rows: number): void {
    this.writer.resize(cols, rows, this.clock());
  }

  // Flush the buffered cast to disk, before close() returns because the command may exit right after it,
  // and rotate the directory. Rotation keeps the last `keep` casts
  // (mirrors the Journal's keep-last-N posture, journal.ts rotate()); the asymmetry the brief
  // names: the daemon's Journal rotation thins ROWS it owns, but the renderer owns these FILES, so
  // rotation lives here and simply deletes the oldest cast files — the daemon can't (and won't)
  // reach into a directory it does not own.
  close(): void {
    this.writer.finalizeEmpty();
    writeFileSync(this.path, this.buffer);
    rotateRecordings(this.dir, this.keep);
  }
}

// Keep the newest `keep` cast files in `dir`, deleting the oldest. Ordered by file mtime, not by
// name: session ids carry heterogeneous prefixes (loop/resume/review), so lexical order is NOT
// creation order and a lexical sort can evict a NEWER cast. A wall-clock mtime stat is fine here —
// this is renderer-side and never re-driven, so it can't make replay flap (ADR-0010 untouched).
export function rotateRecordings(dir: string, keep: number): void {
  let casts: { name: string; mtimeMs: number }[];
  try {
    casts = readdirSync(dir)
      .filter((f) => f.endsWith(".cast"))
      .map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
  } catch {
    return;
  }
  const stale = casts.slice(0, Math.max(0, casts.length - keep));
  for (const f of stale) rmSync(join(dir, f.name), { force: true });
}

// The number of casts kept by rotation. Mirrors the Journal's keep-full count (journal.ts
// KEEP_FULL = 20) so a session whose Journal rows survive also keeps its cast, and a session
// thinned out of the Journal loses its cast on the next rotation — the two records age together.
export const KEEP_RECORDINGS = 20;

// A tee Writable: a WriteStream-shaped object that forwards every write to a delegate stream (the
// real terminal stdout) AND mirrors the bytes into a SessionRecorder. This is the renderer's
// hook into the output path: opentui's CliRenderer takes its `stdout` stream at construction
// (CliRendererConfig.stdout), so wrapping the stream here is the clean, honest tee — the renderer
// writes exactly as before and the recorder observes the same bytes, never altering them. opentui
// exposes no per-write output event, so wrapping the stream at construction is the seam.
//
// Only the methods CliRenderer uses are implemented (write/end + the WriteStream fields it reads:
// columns/rows/isTTY); the cast object is the structural WriteStream the renderer constructor
// wants. A write of a Buffer is decoded to utf8 for the cast (the bytes are terminal output).
export function teeStream(
  delegate: NodeJS.WriteStream,
  recorder: Pick<SessionRecorder, "record">,
): NodeJS.WriteStream {
  const tee = Object.create(delegate) as NodeJS.WriteStream;
  tee.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    recorder.record(text);
    // Forward to the real stream unchanged. The callback (last arg, if a function) is preserved so
    // the renderer's backpressure handling is untouched — the tee is invisible to it.
    return (delegate.write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as NodeJS.WriteStream["write"];
  return tee;
}

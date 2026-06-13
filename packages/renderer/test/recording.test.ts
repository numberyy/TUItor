import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AsciicastWriter,
  type CastHeader,
  recordingsDir,
  rotateRecordings,
  SessionRecorder,
  teeStream,
} from "../src/index";

// Session recording tests (v0.2; asciinema). Token-free and terminal-free by construction: the
// writer is fed bytes + an injected timer, never a real stdout; the tee forwards to a stub stream.
// The asciicast v3 encoding (header line, [interval, "o", data] events, delta intervals) and the
// rotation (keep last N) are pure functions of their inputs, so the golden cast is exact.

const HEADER: CastHeader = { version: 3, term: { cols: 80, rows: 24 }, timestamp: 1_700_000_000 };

describe("AsciicastWriter — v3 encoding", () => {
  test("emits the header line first, then one [interval, 'o', data] event per chunk", () => {
    const lines: string[] = [];
    const w = new AsciicastWriter(HEADER, (l) => lines.push(l));
    // t0 = timestamp*1000 = 1_700_000_000_000 ms. Chunks at +0ms and +500ms.
    w.output("hello", 1_700_000_000_000);
    w.output("world", 1_700_000_000_500);
    expect(JSON.parse(lines[0] ?? "")).toEqual(HEADER);
    expect(JSON.parse(lines[1] ?? "")).toEqual([0, "o", "hello"]);
    // Interval is the DELTA from the previous event in seconds (v3), not an absolute offset.
    expect(JSON.parse(lines[2] ?? "")).toEqual([0.5, "o", "world"]);
  });

  test("intervals are deltas between consecutive events, not cumulative offsets", () => {
    const lines: string[] = [];
    const w = new AsciicastWriter(HEADER, (l) => lines.push(l));
    w.output("a", 1_700_000_000_000); // +0
    w.output("b", 1_700_000_001_000); // +1s
    w.output("c", 1_700_000_001_250); // +0.25s since b
    expect(JSON.parse(lines[2] ?? "")[0]).toBe(1);
    expect(JSON.parse(lines[3] ?? "")[0]).toBe(0.25);
  });

  test("a non-monotonic clock never writes a negative interval (clamped at 0)", () => {
    const lines: string[] = [];
    const w = new AsciicastWriter(HEADER, (l) => lines.push(l));
    w.output("a", 1_700_000_001_000);
    w.output("b", 1_700_000_000_000); // earlier than the previous event
    expect(JSON.parse(lines[2] ?? "")[0]).toBe(0);
  });

  test("control bytes and unicode in the data are JSON-escaped (a parseable cast)", () => {
    const lines: string[] = [];
    const w = new AsciicastWriter(HEADER, (l) => lines.push(l));
    w.output("\x1b[2J\nüé", 1_700_000_000_000);
    // The line round-trips through JSON.parse with the raw bytes intact.
    expect(JSON.parse(lines[1] ?? "")).toEqual([0, "o", "\x1b[2J\nüé"]);
  });

  test("a session with no output still produces a valid header-only cast", () => {
    const lines: string[] = [];
    const w = new AsciicastWriter(HEADER, (l) => lines.push(l));
    w.finalizeEmpty();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toEqual(HEADER);
  });
});

describe("SessionRecorder — file + injected clock", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tuitor-rec-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("writes a <session>.cast under the recordings dir with the encoded events", () => {
    let t = 1_700_000_000_000;
    const clock = () => t;
    const rec = new SessionRecorder(dir, "sess-1", 80, 24, clock, 20);
    rec.record("frame-1");
    t += 1000;
    rec.record("frame-2");
    rec.close();
    const cast = readFileSync(join(dir, "sess-1.cast"), "utf8").trim().split("\n");
    expect(JSON.parse(cast[0] ?? "")).toEqual({
      version: 3,
      term: { cols: 80, rows: 24 },
      timestamp: 1_700_000_000,
    });
    expect(JSON.parse(cast[1] ?? "")).toEqual([0, "o", "frame-1"]);
    expect(JSON.parse(cast[2] ?? "")).toEqual([1, "o", "frame-2"]);
  });

  test("recordingsDir is the data-dir-relative recordings/ path", () => {
    expect(recordingsDir("/data")).toBe(join("/data", "recordings"));
  });
});

describe("rotation — keep the last N casts", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tuitor-rot-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Write a cast with an explicit mtime (seconds since epoch) so rotation order is exact and
  // never tied on a same-instant write — rotation sorts by mtime, not by name.
  function writeCastAt(name: string, mtimeSec: number): void {
    writeFileSync(join(dir, name), "x");
    utimesSync(join(dir, name), mtimeSec, mtimeSec);
  }

  test("keeps the newest N casts by mtime and deletes the oldest", () => {
    ["s01", "s02", "s03", "s04", "s05"].forEach((s, i) => {
      writeCastAt(`${s}.cast`, 1000 + i);
    });
    rotateRecordings(dir, 2);
    const left = readdirSync(dir).sort();
    expect(left).toEqual(["s04.cast", "s05.cast"]);
  });

  // Regression (recording-rotation-lexical): session ids carry heterogeneous prefixes, so lexical
  // order is NOT creation order. Here the newest cast sorts FIRST lexically — a lexical rotation
  // would evict it. Rotation by mtime keeps the genuinely newest two regardless of name order.
  test("evicts by age, not by name, when lexical order opposes creation order", () => {
    writeCastAt("zzz-oldest.cast", 1000);
    writeCastAt("mmm-middle.cast", 2000);
    writeCastAt("aaa-newest.cast", 3000); // sorts first lexically, but is the newest
    rotateRecordings(dir, 2);
    const left = readdirSync(dir).sort();
    expect(left).toEqual(["aaa-newest.cast", "mmm-middle.cast"]);
    expect(left).not.toContain("zzz-oldest.cast");
  });

  test("a directory already within the keep count is untouched", () => {
    writeFileSync(join(dir, "s01.cast"), "x");
    rotateRecordings(dir, 20);
    expect(readdirSync(dir)).toEqual(["s01.cast"]);
  });

  test("non-cast files are never deleted by rotation", () => {
    writeCastAt("s01.cast", 1000);
    writeCastAt("s02.cast", 2000); // newer
    writeFileSync(join(dir, "notes.txt"), "keep me");
    rotateRecordings(dir, 1);
    const left = readdirSync(dir).sort();
    expect(left).toContain("notes.txt");
    expect(left).toContain("s02.cast");
    expect(left).not.toContain("s01.cast");
  });

  test("a SessionRecorder's close() rotates, keeping the last N casts", () => {
    const clock = () => 1_700_000_000_000;
    // Three pre-existing casts (aged oldest→newest) plus this one written last by close(); keep=2
    // must leave the two newest by mtime — the just-written "d" and the newest pre-existing "c".
    ["a", "b", "c"].forEach((s, i) => {
      writeFileSync(join(dir, `${s}.cast`), "x");
      utimesSync(join(dir, `${s}.cast`), 1000 + i, 1000 + i);
    });
    const rec = new SessionRecorder(dir, "d", 80, 24, clock, 2);
    rec.record("hi");
    rec.close();
    expect(readdirSync(dir).sort()).toEqual(["c.cast", "d.cast"]);
  });
});

describe("teeStream — passive forward + mirror (the disable flag is upstream)", () => {
  test("every write forwards to the delegate unchanged AND is mirrored to the recorder", () => {
    const forwarded: string[] = [];
    const mirrored: string[] = [];
    const delegate = {
      write: (chunk: string | Uint8Array) => {
        forwarded.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      },
      columns: 80,
      rows: 24,
      isTTY: true,
    } as unknown as NodeJS.WriteStream;
    const tee = teeStream(delegate, { record: (d) => mirrored.push(d) });
    tee.write("\x1b[Hframe");
    tee.write(Buffer.from("bytes", "utf8"));
    // Forwarded to the delegate (the stub decodes for comparison) — the tee passes the chunk
    // through unchanged; it is invisible to the renderer's output path.
    expect(forwarded).toEqual(["\x1b[Hframe", "bytes"]);
    // Mirrored as decoded text for the cast.
    expect(mirrored).toEqual(["\x1b[Hframe", "bytes"]);
  });
});

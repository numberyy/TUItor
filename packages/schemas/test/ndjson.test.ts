import { describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import { FrameBuffer, FrameWriter, MAX_FRAME_BYTES } from "../src/index";

// The shared NDJSON framing used by the daemon server, the agent client, and the CLI client.
// One implementation, tested once: line splitting with the byte-accurate frame cap, and a
// backpressure-aware writer that never silently truncates a frame under a short write.

const bytes = (text: string) => Buffer.from(text, "utf8");

describe("FrameBuffer", () => {
  test("splits complete lines and holds an unterminated remainder", () => {
    const b = new FrameBuffer();
    expect(b.push(bytes("abc"))).toEqual([]); // no newline yet — held, not parsed
    expect(b.push(bytes("def\nghi"))).toEqual(["abcdef"]); // first line completes; ghi held
    expect(b.push(bytes("\n"))).toEqual(["ghi"]);
  });

  test("skips blank lines", () => {
    const b = new FrameBuffer();
    expect(b.push(bytes("\n\nx\n\n"))).toEqual(["x"]);
  });

  test("handles multiple complete lines in one chunk, in order", () => {
    const b = new FrameBuffer();
    expect(b.push(bytes("one\ntwo\nthree\n"))).toEqual(["one", "two", "three"]);
  });

  test("a character that is cut between two chunks stays whole, at each place of the cut", () => {
    const line = "é ≤ 힙 😀";
    const frame = bytes(`${line}\n`);
    for (let cut = 1; cut < frame.length; cut++) {
      const b = new FrameBuffer();
      expect([...b.push(frame.subarray(0, cut)), ...b.push(frame.subarray(cut))]).toEqual([line]);
    }
  });

  test("overCap measures bytes, not UTF-16 code units, so multibyte input is bounded honestly", () => {
    const b = new FrameBuffer();
    // 3-byte CJK chars: a string of length (cap/2)+10 is well under cap in code units but over
    // it in UTF-8 bytes. The old `buffer.length` check would have missed this.
    const cjk = "数".repeat(Math.ceil(MAX_FRAME_BYTES / 3) + 10); // each "数" is 3 UTF-8 bytes
    expect(cjk.length).toBeLessThan(MAX_FRAME_BYTES); // under cap in UTF-16 units
    expect(Buffer.byteLength(cjk, "utf8")).toBeGreaterThan(MAX_FRAME_BYTES); // over cap in bytes
    b.push(bytes(cjk));
    expect(b.overCap()).toBe(true);
  });

  test("overCap is false while a frame boundary is still in sight", () => {
    const b = new FrameBuffer();
    b.push(bytes(`${"x".repeat(MAX_FRAME_BYTES + 100)}\n`)); // a complete (over-cap) line is drained
    expect(b.overCap()).toBe(false); // nothing unterminated remains over the cap
  });
});

// A fake socket whose write() accepts at most `accept` bytes per call (simulating backpressure)
// and records everything it eventually accepts, so a test can assert the full frame survives.
function fakeSocket(accept: number) {
  const written: number[] = [];
  const socket = {
    write(data: string | ArrayBufferView | ArrayBuffer): number {
      // Respect a typed-array view's offset/length — a subarray shares the underlying buffer,
      // so reading data.buffer wholesale would be wrong (and would mask a real slice bug).
      let bytes: Buffer;
      if (typeof data === "string") bytes = Buffer.from(data, "utf8");
      else if (data instanceof ArrayBuffer) bytes = Buffer.from(data);
      else bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const n = Math.min(accept, bytes.length);
      for (let i = 0; i < n; i++) written.push(bytes[i] as number);
      return n;
    },
  } as unknown as Socket<unknown>;
  return { socket, written };
}

describe("FrameWriter backpressure", () => {
  test("a frame larger than one write is buffered and flushed on drain, never truncated", () => {
    const { socket, written } = fakeSocket(8); // accept only 8 bytes per write
    const w = new FrameWriter();
    const value = { hello: "x".repeat(50) };
    const expected = `${JSON.stringify(value)}\n`;

    w.write(socket, value); // accepts only the first 8 bytes; the rest is buffered
    expect(written.length).toBe(8);

    // Drain repeatedly until the whole frame has been accepted.
    for (let i = 0; i < 100 && written.length < Buffer.byteLength(expected, "utf8"); i++) {
      w.flush(socket);
    }
    expect(Buffer.from(written).toString("utf8")).toBe(expected);
  });

  test("slices the unwritten tail in bytes, so a partial multibyte frame is not corrupted", () => {
    // accept 1 byte/write forces the slice to land mid-multibyte-char repeatedly; a UTF-16
    // slice would re-emit corrupted bytes. The reassembled output must be byte-exact.
    const { socket, written } = fakeSocket(1);
    const w = new FrameWriter();
    const value = { s: "héllo 数😀" };
    const expected = `${JSON.stringify(value)}\n`;
    w.write(socket, value);
    for (let i = 0; i < 200 && written.length < Buffer.byteLength(expected, "utf8"); i++) {
      w.flush(socket);
    }
    expect(Buffer.from(written).toString("utf8")).toBe(expected);
  });
});

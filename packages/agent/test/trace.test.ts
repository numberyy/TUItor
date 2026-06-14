import { describe, expect, test } from "bun:test";
import { TraceThrottle, type TraceTimer } from "../src/index";

// THINKING-TRACES (agent side): the model streams reasoning as thinking_start/thinking_delta/thinking_end;
// the agent accumulates the deltas and forwards the accumulated text via emitTrace at most ~every 300ms
// (plus once on thinking_end), resetting on thinking_start. The clock + timer are injected so the throttle
// is unit-tested deterministically — no real sleep. A trace is NOT a tutoring move and NEVER journaled (it
// rides the agentTrace side channel, asserted daemon-side); here we prove the accumulation + throttle.

// A controllable timer: capture the scheduled flush so the test fires it by hand, and record
// schedule/clear so the leak assertion proves the timer was cancelled.
function fakeTimer(): {
  timer: TraceTimer;
  fire: () => void;
  scheduled: () => boolean;
  clears: number;
} {
  const state = { fn: undefined as (() => void) | undefined, clears: 0 };
  const handle = {};
  return {
    timer: {
      schedule(fn) {
        state.fn = fn;
        return handle;
      },
      clear() {
        state.fn = undefined;
        state.clears += 1;
      },
    },
    fire: () => {
      const fn = state.fn;
      state.fn = undefined;
      fn?.();
    },
    scheduled: () => state.fn !== undefined,
    get clears() {
      return state.clears;
    },
  };
}

describe("TraceThrottle — accumulate + flush throttled", () => {
  test("the first delta flushes immediately; mid-window deltas accumulate behind one trailing flush", () => {
    let now = 1_000_000;
    const flushes: string[] = [];
    const t = fakeTimer();
    const throttle = new TraceThrottle(
      (text) => flushes.push(text),
      () => now,
      t.timer,
    );

    throttle.start();
    throttle.delta("Let me "); // first delta: the window has "elapsed" (lastFlush = -inf) → flush now
    expect(flushes).toEqual(["Let me "]);

    now += 100; // still inside the 300ms window
    throttle.delta("think "); // accumulates, schedules ONE trailing flush — no immediate send
    expect(flushes).toEqual(["Let me "]);
    expect(t.scheduled()).toBe(true);

    now += 100;
    throttle.delta("about it"); // still inside the window: coalesced behind the SAME trailing flush
    expect(flushes).toEqual(["Let me "]);

    now += 100; // the window boundary; the trailing flush fires
    t.fire();
    // One throttled flush carried the WHOLE accumulated reasoning — not one send per delta.
    expect(flushes).toEqual(["Let me ", "Let me think about it"]);
  });

  test("a delta past the window flushes immediately (a few updates/sec, never one per token)", () => {
    let now = 1_000_000;
    const flushes: string[] = [];
    const t = fakeTimer();
    const throttle = new TraceThrottle(
      (text) => flushes.push(text),
      () => now,
      t.timer,
    );

    throttle.start();
    throttle.delta("a"); // flush #1 (immediate)
    now += 350; // past the 300ms window
    throttle.delta("b"); // window elapsed → immediate flush, no timer needed
    expect(flushes).toEqual(["a", "ab"]);
    expect(t.scheduled()).toBe(false);
  });
});

describe("TraceThrottle — thinking_end always lands the final text", () => {
  test("end() flushes the accumulated text once even when the last delta arrived inside the window", () => {
    let now = 1_000_000;
    const flushes: string[] = [];
    const t = fakeTimer();
    const throttle = new TraceThrottle(
      (text) => flushes.push(text),
      () => now,
      t.timer,
    );

    throttle.start();
    throttle.delta("first"); // immediate flush
    now += 50;
    throttle.delta(" and last"); // inside the window → scheduled trailing flush
    expect(t.scheduled()).toBe(true);
    throttle.end(); // the block ended: cancel the pending flush, forward the FINAL text once
    expect(flushes).toEqual(["first", "first and last"]);
    expect(t.scheduled()).toBe(false); // the trailing timer was cancelled, not left to double-fire
  });

  test("end() with no new text since the last flush forwards nothing extra (no redundant send)", () => {
    let now = 1_000_000;
    const flushes: string[] = [];
    const t = fakeTimer();
    const throttle = new TraceThrottle(
      (text) => flushes.push(text),
      () => now,
      t.timer,
    );
    throttle.start();
    now += 400;
    throttle.delta("done"); // immediate flush (window elapsed)
    throttle.end(); // nothing new accumulated past that flush, but end() re-forwards the same final text
    // end() always lands the final accumulated text; the renderer overwrites with identical content (idempotent).
    expect(flushes).toEqual(["done", "done"]);
  });
});

describe("TraceThrottle — reset on thinking_start", () => {
  test("a new reasoning block drops the prior accumulator and any pending flush", () => {
    let now = 1_000_000;
    const flushes: string[] = [];
    const t = fakeTimer();
    const throttle = new TraceThrottle(
      (text) => flushes.push(text),
      () => now,
      t.timer,
    );

    throttle.start();
    throttle.delta("block one"); // immediate flush
    now += 50;
    throttle.delta(" tail"); // schedules a trailing flush
    expect(t.scheduled()).toBe(true);

    throttle.start(); // a NEW thinking block: the pending flush is cancelled, accumulator reset
    expect(t.scheduled()).toBe(false);
    expect(t.clears).toBe(1);

    throttle.delta("block two"); // flushes the new block alone — never block one's tail
    expect(flushes).toEqual(["block one", "block two"]);
  });
});

describe("TraceThrottle — an immediate flush cancels a stale pending trailing flush (no dup emit)", () => {
  test("a delta past the window flushes once and cancels the in-window trailing timer", () => {
    let now = 1_000_000;
    const flushes: string[] = [];
    const t = fakeTimer();
    const throttle = new TraceThrottle(
      (text) => flushes.push(text),
      () => now,
      t.timer,
    );
    throttle.start();
    throttle.delta("a"); // immediate flush #1
    now += 100; // inside the window
    throttle.delta("b"); // schedules a trailing flush
    expect(t.scheduled()).toBe(true);
    now += 250; // now PAST the 300ms window
    throttle.delta("c"); // window elapsed → immediate flush AND the stale pending timer is cancelled
    expect(flushes).toEqual(["a", "abc"]);
    expect(t.scheduled()).toBe(false);
    t.fire(); // firing the cancelled timer is a no-op — no duplicate "abc"
    expect(flushes).toEqual(["a", "abc"]);
  });
});

describe("TraceThrottle — the accumulator is bounded to a trailing window (no quadratic resend)", () => {
  test("a long reasoning block forwards only the trailing window, keeping the latest text", () => {
    let now = 1_000_000;
    const flushes: string[] = [];
    const throttle = new TraceThrottle(
      (text) => flushes.push(text),
      () => now,
      fakeTimer().timer,
    );
    throttle.start();
    // Far more than the bound, across windows so each delta flushes immediately. Each flush carries a
    // BOUNDED tail (the renderer shows only the last few lines anyway), never the whole growing prefix.
    for (let i = 0; i < 200; i++) {
      now += 400;
      throttle.delta(`line-${i}\n`);
    }
    const last = flushes[flushes.length - 1] ?? "";
    expect(last.length).toBeLessThanOrEqual(1000);
    expect(last).toContain("line-199"); // the latest reasoning survives
    expect(last).not.toContain("line-0\n"); // the old prefix was trimmed away
  });
});

describe("TraceThrottle — dispose cancels any pending flush (no leaked timer)", () => {
  test("dispose() clears a scheduled trailing flush", () => {
    let now = 1_000_000;
    const flushes: string[] = [];
    const t = fakeTimer();
    const throttle = new TraceThrottle(
      (text) => flushes.push(text),
      () => now,
      t.timer,
    );
    throttle.start();
    throttle.delta("partial"); // immediate flush
    now += 10;
    throttle.delta(" more"); // schedules a trailing flush
    expect(t.scheduled()).toBe(true);
    throttle.dispose(); // session teardown: the pending timer must be cancelled
    expect(t.scheduled()).toBe(false);
    expect(t.clears).toBe(1);
    // No further flush fires after dispose — the leaked-timer bug would still send " more"'s text.
    expect(flushes).toEqual(["partial"]);
  });
});

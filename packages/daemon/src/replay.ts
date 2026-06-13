import type { DispatchResponse } from "@tuitor/schemas";
import { openDb } from "./db";
import { Dispatch } from "./dispatch";
import type { Journal, JournalEntry } from "./journal";

// Replay (doc 6 §3, ADR-0010): recorded sessions are the v0.1 integration suite — there is
// no separate hand-written Dispatch test suite, fixtures carry that load. Two modes:
//
//   verification — re-drive a recorded session's requests through a fresh Dispatch+Registrar
//   over a clean in-memory DB and deep-equal each response against the recording. The
//   injected clock rides each request's own context, so a faithful re-run is byte-stable.
//   Any divergence is reported, not thrown.
//
//   playback — a timed feed of recorded envelopes (request + recorded response) at a speed
//   multiplier, for UI iteration (step 5). No daemon logic runs; the recording is the
//   source. Inter-call gaps come from the recorded clock, scaled by `speed`.

export type Divergence = {
  index: number;
  callId: string;
  expected: DispatchResponse;
  actual: DispatchResponse;
};

export type VerificationResult = { ok: true } | { ok: false; divergences: Divergence[] };

// Re-drive every recorded request of `session` through a fresh Dispatch and diff responses.
// Thinned rows (response dropped by rotation) are re-derived by the fresh run and accepted
// as long as the fresh run itself succeeds — there is nothing recorded to diff against.
export function verify(recorded: JournalEntry[]): VerificationResult {
  const fresh = new Dispatch(openDb(":memory:"));
  const divergences: Divergence[] = [];
  recorded.forEach((entry, index) => {
    if (entry.request.method === "taintSession") return; // taint rows are journaled effects, not re-driven calls
    const actual = fresh.handle(entry.request);
    // A thinned row's recorded response was dropped by rotation and replaced with a
    // re-derivable placeholder ({outcome:"ok",value:null}); there is nothing recorded to diff
    // against, so re-drive it (to keep the request stream's effects in place for later rows) but
    // never deep-equal it. Diffing the real re-derived value (e.g. a reveal's refusal, an
    // itemState Item) against the placeholder would be a spurious divergence (finding).
    if (entry.thinned) return;
    // Diff in JSON terms — the form the Journal stores. A live result may carry a key set to
    // `undefined` (e.g. fsrs.lastReview); JSON drops it, so the recording never has it.
    // Canonicalizing both sides through JSON makes the diff match what replay must protect.
    if (!deepEqual(jsonShape(actual), entry.response)) {
      divergences.push({ index, callId: entry.request.callId, expected: entry.response, actual });
    }
  });
  return divergences.length === 0 ? { ok: true } : { ok: false, divergences };
}

// Verify a recorded session straight from a Journal by id.
export function verifySession(journal: Journal, session: string): VerificationResult {
  return verify(journal.read(session));
}

// A playback step: the recorded envelope plus the scaled delay to wait before emitting it.
export type PlaybackStep = { entry: JournalEntry; delayMs: number };

// Turn a recorded session into a timed feed at `speed` (1 = real time, 2 = twice as fast).
// Pure: it computes the schedule from the recorded clock; the caller (renderer, step 5)
// owns the actual waiting. No daemon logic runs — the recording is the source of truth.
export function playback(recorded: JournalEntry[], speed = 1): PlaybackStep[] {
  let prev: number | undefined;
  return recorded.map((entry) => {
    const gap = prev === undefined ? 0 : Math.max(0, entry.recordedMs - prev);
    prev = entry.recordedMs;
    return { entry, delayMs: gap / speed };
  });
}

// Canonicalize a value to its JSON shape: drops undefined-valued keys exactly as the
// Journal's JSON.stringify did on the way in, so both sides of the diff are comparable.
function jsonShape(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v));
}

// Structural deep-equal over JSON-shaped values (envelopes are JSON). Order-sensitive for
// arrays (call order is load-bearing) and key-insensitive for objects.
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    if (ka.length !== kb.length) return false;
    return ka.every((k) =>
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

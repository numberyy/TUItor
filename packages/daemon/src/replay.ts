import type { DispatchResponse } from "@tuitor/schemas";
import { openDb } from "./db";
import { Dispatch } from "./dispatch";
import type { JournalEntry } from "./journal";

// Verification replay (doc 6 §3, ADR-0010): re-drive a recorded session's requests through a fresh
// Dispatch+Registrar over a clean in-memory DB and deep-equal each response against the recording.
// The injected clock rides each request's own context, so a faithful re-run is byte-stable. Any
// divergence is reported, not thrown.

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
  // A recorded session may include code runs, which spawn a sandbox worker on the fresh Dispatch. Tear it down after the re-drive so verify leaves no live worker.
  try {
    return verifyInto(fresh, recorded, divergences);
  } finally {
    fresh.disposeSandbox();
  }
}

function verifyInto(
  fresh: Dispatch,
  recorded: JournalEntry[],
  divergences: Divergence[],
): VerificationResult {
  recorded.forEach((entry, index) => {
    const actual = fresh.handle(entry.request);
    // A startAgent row spawns the per-session agent CHILD, a non-replayable side effect (the pi
    // agent is not part of byte-stable replay, ADR-0017).
    // Its response carries `spawned`, which depends on whether THIS Dispatch was stood up with a
    // socket path (the recording's daemon was; the fresh verify Dispatch is not), so re-driving and
    // diffing it would be a spurious divergence. Re-drive for its (no-op) effect, never diff it.
    if (entry.request.method === "startAgent") return;
    // A thinned row's recorded response was dropped by rotation and replaced with a
    // re-derivable placeholder ({outcome:"ok",value:null}); there is nothing recorded to diff
    // against, so re-drive it (to keep the request stream's effects in place for later rows) but
    // never deep-equal it. Diffing the real re-derived value against the placeholder would be a
    // spurious divergence.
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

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
  // A recorded session may include run_code / execution-grading calls (v0.2), which spawn a sandbox
  // worker on the fresh Dispatch. Tear it down after the re-drive so verify leaves no live worker.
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
    // A restrictSession row must be re-driven so the fresh Dispatch reconstructs the restriction state
    // — otherwise restriction-bearing responses (a runCode run's provenance, a memory-out read)
    // diverge because the replayed session is Trusted where the recording was Restricted (ADR-0010 +
    // ADR-0027, finding). Its EFFECT applies above via handle(); we only skip diffing its OWN
    // response, because the synthetic memory-out effect rows carry a `cause` the re-driven explicit
    // route does not echo — a spurious divergence, not a real one. The restriction it set is what
    // later rows depend on.
    if (entry.request.method === "restrictSession") return;
    // A startAgent row spawns the per-session agent CHILD, a non-replayable side effect (the pi
    // agent is not part of byte-stable replay — same posture as the judge/mcp children, ADR-0017).
    // Its response carries `spawned`, which depends on whether THIS Dispatch was stood up with a
    // socket path (the recording's daemon was; the fresh verify Dispatch is not), so re-driving and
    // diffing it would be a spurious divergence. Re-drive for its (no-op) effect, never diff it. The
    // canvas pushes it would not produce are irrelevant — pushes are delivery, never response state.
    if (entry.request.method === "startAgent") return;
    // installExtension/previewExtension READ the filesystem (the extension dir's manifest + every
    // contributed module) to build their response — an install-ceremony side effect, not a byte-stable
    // state transition. The dir may be gone (or edited) at replay time, so re-driving and diffing the
    // response is a spurious divergence (the response embeds disk-derived manifest+scan). Re-drive for
    // its (idempotent) effect — the durable landing is the install-ledger + installed-rung component
    // rows, which DO replay from the journaled request — but never diff its own response, same posture
    // as startAgent (a non-replayable side effect, ADR-0010).
    if (
      entry.request.method === "installExtension" ||
      entry.request.method === "previewExtension"
    ) {
      return;
    }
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

import {
  DIGEST_VERSION,
  type Digest,
  type Event,
  type EventKind,
  type MasteryDelta,
} from "@tuitor/schemas";

// EventDigest (CONTEXT: Digest; doc 6 §4): raw semantic events in, coalesced wake-up Digests
// out. Lives in tuitord between the event stream and the agent loop. The wake policy is a
// static, versioned table — data, testable and diffable — not code branches: immediate wake
// for learner messages, coalescing windows for mechanical bursts (quiz answers and the like).
// It composes Digests (Zod objects, never prose) from the raw event stream plus Registrar
// records the caller hands in (mastery deltas). No struggle derivation in v0.1 (v0.2).
//
// No ambient clock (ADR-0010): every event carries its own `atMs`, and window closure is
// driven by the next event's time or an explicit `tick(nowMs)` — never a wall-clock read. So
// the whole wake-up economy replays byte-identically under a fake clock.

// The wake-policy table is versioned so a test can pin it: a behavior change is a deliberate
// version bump, not a silent drift.
export const WAKE_POLICY_VERSION = 1;

// Per-kind wake behavior. `immediate` wakes the agent now (and flushes any pending burst
// first, so nothing coalesced is lost or reordered). `coalesce` buffers into the current
// mechanical-burst window. The window length and the idle threshold are the only constants;
// they live in the table so they are diffable.
export type WakeBehavior = "immediate" | "coalesce";

export type WakePolicy = {
  version: number;
  // Coalescing-window length: a burst of mechanical events within this span of each other
  // collapses into one wake. A gap >= this closes the window (boundary is inclusive-close,
  // pinned by a test).
  coalesceWindowMs: number;
  // Idle-wake threshold: silence this long after the last event wakes the agent with `idle`.
  idleThresholdMs: number;
  // The closed map from event kind to behavior. Exhaustive over the EventKind union — a new
  // kind that forgets to add a row fails the exhaustiveness test.
  behavior: Record<EventKind, WakeBehavior>;
};

export const WAKE_POLICY: WakePolicy = {
  version: WAKE_POLICY_VERSION,
  coalesceWindowMs: 5_000,
  idleThresholdMs: 90_000,
  behavior: {
    learner_message: "immediate",
    quiz_answered: "coalesce",
    hint_requested: "coalesce",
    answer_revealed: "coalesce",
  },
};

// One mechanical event reduced to a human-readable summary line for the burst Digest. Pure;
// no clock, no record lookup.
function summarize(e: Exclude<Event, { kind: "learner_message" }>): string {
  switch (e.kind) {
    case "quiz_answered":
      return `quiz ${e.item} answered ${e.correct ? "correctly" : "incorrectly"}`;
    case "hint_requested":
      return `hint ${e.level} taken on ${e.item}`;
    case "answer_revealed":
      return `answer revealed on ${e.item}`;
  }
}

export class EventDigest {
  private readonly window: Exclude<Event, { kind: "learner_message" }>[] = [];
  // The time the current coalescing window opened (the first buffered event's `atMs`).
  private windowOpenedMs: number | undefined;
  // The time of the most recent event of any kind — the idle clock's reference.
  private lastEventMs: number | undefined;

  constructor(
    private readonly session: string,
    private readonly policy: WakePolicy = WAKE_POLICY,
  ) {}

  // Feed one event. Returns the Digests it wakes the agent with *now* (usually zero or one):
  // a learner message wakes immediately, flushing any pending mechanical burst first so the
  // coalesced events are never lost and always precede the message in wake order. A mechanical
  // event that lands a full window past the open burst closes that burst (emitting it) before
  // joining a fresh one — so a long-running session emits one burst per quiet gap.
  ingest(event: Event, records: DigestRecords = {}): Digest[] {
    const out: Digest[] = [];
    // Close the open burst if this event lands at or past the window edge (inclusive close):
    // the boundary case (exactly coalesceWindowMs later) closes the prior window.
    if (
      this.windowOpenedMs !== undefined &&
      event.atMs - this.windowOpenedMs >= this.policy.coalesceWindowMs
    ) {
      const burst = this.flushBurst(records);
      if (burst) out.push(burst);
    }
    this.lastEventMs = event.atMs;

    if (event.kind === "learner_message") {
      // Immediate wake: flush any still-open burst first so coalesced events precede the
      // message in wake order (never lost, never reordered).
      const burst = this.flushBurst(records);
      if (burst) out.push(burst);
      out.push(this.compose("learner_message", [`learner: ${event.text}`], records));
      return out;
    }
    // A coalescing event joins (or opens) the current mechanical window.
    if (this.windowOpenedMs === undefined) this.windowOpenedMs = event.atMs;
    this.window.push(event);
    return out;
  }

  // Close the current coalescing window without a new event — driven by an injected clock, not
  // a wall read. Emits the pending mechanical burst (if any), and an `idle` wake if the agent
  // has been silent past the idle threshold since the last event. Ordering: a pending burst
  // always precedes an idle wake (the burst happened first).
  tick(nowMs: number, records: DigestRecords = {}): Digest[] {
    const out: Digest[] = [];
    if (
      this.windowOpenedMs !== undefined &&
      nowMs - this.windowOpenedMs >= this.policy.coalesceWindowMs
    ) {
      const burst = this.flushBurst(records);
      if (burst) out.push(burst);
    }
    if (
      this.lastEventMs !== undefined &&
      this.window.length === 0 &&
      nowMs - this.lastEventMs >= this.policy.idleThresholdMs
    ) {
      out.push({
        ...this.compose("idle", ["learner idle"], records),
        idleMs: nowMs - this.lastEventMs,
      });
      // One idle wake per quiet stretch: advance the reference so a later tick doesn't re-wake.
      this.lastEventMs = nowMs;
    }
    return out;
  }

  // Force-close any pending burst (e.g. at session end) regardless of timing.
  flush(records: DigestRecords = {}): Digest[] {
    const burst = this.flushBurst(records);
    return burst ? [burst] : [];
  }

  private flushBurst(records: DigestRecords): Digest | undefined {
    if (this.window.length === 0) {
      this.windowOpenedMs = undefined;
      return undefined;
    }
    const summaries = this.window.map(summarize);
    this.window.length = 0;
    this.windowOpenedMs = undefined;
    return this.compose("mechanical_burst", summaries, records);
  }

  private compose(reason: Digest["reason"], summaries: string[], records: DigestRecords): Digest {
    return {
      version: DIGEST_VERSION,
      session: this.session,
      reason,
      summaries,
      masteryDeltas: records.masteryDeltas ?? [],
    };
  }
}

// Registrar-derived material the caller composes into a Digest (doc 6 §4: "composes Digests
// from the raw event stream plus Registrar records"). v0.1 carries mastery deltas; struggle
// is a v0.2 view composed the same way.
export type DigestRecords = { masteryDeltas?: MasteryDelta[] };

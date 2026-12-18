import {
  DIGEST_VERSION,
  type Digest,
  type Event,
  type EventKind,
  type MasteryDelta,
  type StrugglePicture,
  type WakeBehavior,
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
// version bump, not a silent drift. v2 drops the never-emitted hint_requested/answer_revealed rows
// (P1-9): hint/reveal facts reach the agent durably via the record-shaped struggle picture, so the
// parallel events were dead vocabulary — removing them changes the table, hence the bump.
// v3 ADDS the `widget_continue` row (G10/G11), in lockstep with EVENT_VERSION 3 — the exploratory-widget
// continue coalesces like quiz_answered; a new row changes the table, hence the bump.
// v4 DROPS the idle wake and the per-session overrides (spec 12 Phase 1): the Socratic tutor acts only
// on a learner action, so a silence wake and the `suppress` lever had no reader left.
export const WAKE_POLICY_VERSION = 4;

// Per-kind wake behavior. `immediate` wakes the agent now (and flushes any pending burst first, so
// nothing coalesced is lost or reordered). `coalesce` buffers into the current mechanical-burst
// window. The window length is the only constant; it lives in the table so it is diffable.
export type WakePolicy = {
  version: number;
  // Coalescing-window length: a burst of mechanical events within this span of each other
  // collapses into one wake. A gap >= this closes the window (boundary is inclusive-close,
  // pinned by a test).
  coalesceWindowMs: number;
  // The closed map from event kind to behavior. Exhaustive over the EventKind union — a new
  // kind that forgets to add a row fails the exhaustiveness test.
  behavior: Record<EventKind, WakeBehavior>;
};

export const WAKE_POLICY: WakePolicy = {
  version: WAKE_POLICY_VERSION,
  coalesceWindowMs: 5_000,
  behavior: {
    learner_message: "immediate",
    quiz_answered: "coalesce",
    // A Scene-walkthrough step transition coalesces (v0.2): the agent learns the learner's
    // position from the next Digest, never woken per step. Position is a wake-economy fact, not
    // a teaching one — the authoritative move is the `advanceStep` route, this is just its echo.
    step_advanced: "coalesce",
    // An explicit learner continue from an exploratory widget (v3; G10/G11) coalesces, exactly like
    // quiz_answered — it is a mechanical advance, not an urgent message. The agent learns the learner
    // finished exploring from the next Digest and renders the next step; exploration itself is tokenless
    // (client-side), only this explicit continue wakes the agent (mirroring the answer wake economy).
    widget_continue: "coalesce",
    // A Generated Component crash wakes IMMEDIATELY (v0.3; M5): a floored pane is a broken lesson
    // surface, and the traceback is the agent's only path to repair (the repair budget) or to ladder
    // down to T2. Unlike the coalescing mechanical bursts, the agent must ACT on this one — so it
    // never waits in a window. flushing any pending burst first keeps wake order intact.
    component_crash: "immediate",
  },
};

// One event reduced to a human-readable summary line for a Digest. Pure; no clock, no record
// lookup.
function summarize(e: Event): string {
  switch (e.kind) {
    case "learner_message":
      return `learner: ${e.text}`;
    case "quiz_answered":
      return `quiz ${e.item} answered ${e.correct ? "correctly" : "incorrectly"}`;
    case "step_advanced":
      return `walkthrough ${e.handle} stepped ${e.from} → ${e.to}`;
    case "widget_continue":
      return `learner finished exploring widget ${e.handle} and chose to continue`;
    case "component_crash":
      return `component ${e.name}@${e.version} crashed at ${e.phase} (handle ${e.handle}); floored. traceback: ${e.traceback}`;
  }
}

// Stream-shaped struggle state, accumulated under the injected clock (doc 6 §4: EventDigest
// derives pause/burst — "gone unless captured"). Reset per coalescing window so the picture
// is local to the current burst of activity, not a whole-session running total.
type StreamStruggle = {
  // Inter-event gaps observed within the current window and the longest of them (pause structure).
  gaps: number;
  longestGapMs: number;
  // The time of the last event within THIS window (reset per window), so a gap is measured inside
  // the window and the first event of a fresh window never counts a cross-window gap.
  lastInWindowMs: number | undefined;
  // The current run of consecutive incorrect quiz answers on one Item, rapid-fire (frantic
  // resubmits read as struggle). Keyed by Item; reset when a correct answer or a different Item
  // lands.
  burstItem: string | undefined;
  burstWrong: number;
};

export class EventDigest {
  private readonly window: Event[] = [];
  // The time the current coalescing window opened (the first buffered event's `atMs`).
  private windowOpenedMs: number | undefined;
  // Stream-shaped struggle, reset each window.
  private stream: StreamStruggle = freshStream();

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
    // the boundary case (exactly the window length later) closes the prior window.
    if (
      this.windowOpenedMs !== undefined &&
      event.atMs - this.windowOpenedMs >= this.policy.coalesceWindowMs
    ) {
      const burst = this.flushBurst(records);
      if (burst) out.push(burst);
    }
    this.observe(event);

    if (this.policy.behavior[event.kind] === "immediate") {
      // Immediate wake (a learner message, a component crash): flush any still-open burst first so
      // coalesced events precede this wake (never lost, never reordered), then wake on this event.
      // flushBurst already reset the window's stream; the immediate event's own observation rides
      // this wake, so reset the stream after composing it. A component crash carries its traceback
      // in the summary (M5).
      const burst = this.flushBurst(records);
      if (burst) out.push(burst);
      const reason =
        event.kind === "learner_message"
          ? "learner_message"
          : event.kind === "component_crash"
            ? "component_crash"
            : "mechanical_burst";
      out.push(this.compose(reason, [summarize(event)], records));
      this.stream = freshStream();
      return out;
    }
    // A coalescing event joins or opens the current window; it summarizes like the rest at flush.
    if (this.windowOpenedMs === undefined) this.windowOpenedMs = event.atMs;
    this.window.push(event);
    return out;
  }

  // Update the stream-shaped struggle measures from one event, under the injected clock. The
  // pause profile counts the inter-event gap (from the prior event) and tracks the longest; the
  // burst tracks a run of consecutive wrong answers on one Item.
  private observe(event: Event): void {
    if (this.stream.lastInWindowMs !== undefined) {
      const gap = event.atMs - this.stream.lastInWindowMs;
      if (gap >= 0) {
        this.stream.gaps += 1;
        if (gap > this.stream.longestGapMs) this.stream.longestGapMs = gap;
      }
    }
    this.stream.lastInWindowMs = event.atMs;
    if (event.kind === "quiz_answered") {
      if (event.correct) {
        // A correct answer ends any burst on this Item.
        if (this.stream.burstItem === event.item) {
          this.stream.burstItem = undefined;
          this.stream.burstWrong = 0;
        }
      } else if (this.stream.burstItem === event.item) {
        this.stream.burstWrong += 1;
      } else {
        this.stream.burstItem = event.item;
        this.stream.burstWrong = 1;
      }
    }
  }

  // Close the current coalescing window without a new event — driven by an injected clock, not
  // a wall read. Emits the pending mechanical burst once its window has run out.
  tick(nowMs: number, records: DigestRecords = {}): Digest[] {
    if (
      this.windowOpenedMs === undefined ||
      nowMs - this.windowOpenedMs < this.policy.coalesceWindowMs
    ) {
      return [];
    }
    const burst = this.flushBurst(records);
    return burst ? [burst] : [];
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
    const burst = this.compose("mechanical_burst", summaries, records);
    // The window's stream-struggle has been folded into this burst's picture; reset it so the
    // next window starts clean (pause structure is per-burst, not cumulative).
    this.stream = freshStream();
    return burst;
  }

  // Compose the struggle picture from the stream-shaped measures (this EventDigest's state) and
  // the record-shaped half the caller hands in (doc 6 §4: "composes both into one struggle
  // picture"). Returns undefined when there is no evidence either side — a Digest then carries no
  // struggle, never a fabricated empty object. Strictly observational: composing it touches no
  // FSRS state (doc 8).
  private composeStruggle(records: DigestRecords): StrugglePicture | undefined {
    const picture: StrugglePicture = {};
    if (this.stream.gaps > 0) {
      picture.pauseProfile = { gaps: this.stream.gaps, longestGapMs: this.stream.longestGapMs };
    }
    if (this.stream.burstItem !== undefined && this.stream.burstWrong > 1) {
      picture.recentBurst = { item: this.stream.burstItem, wrongResubmits: this.stream.burstWrong };
    }
    const rec = records.struggle;
    if (rec) {
      if (rec.wrongStreaks.length > 0) picture.wrongStreaks = rec.wrongStreaks;
      if (rec.hintDepth.length > 0) picture.hintDepth = rec.hintDepth;
      if (rec.immediateRevealRate !== undefined) {
        picture.immediateRevealRate = rec.immediateRevealRate;
      }
    }
    return Object.keys(picture).length > 0 ? picture : undefined;
  }

  private compose(reason: Digest["reason"], summaries: string[], records: DigestRecords): Digest {
    const struggle = this.composeStruggle(records);
    return {
      version: DIGEST_VERSION,
      session: this.session,
      reason,
      summaries,
      masteryDeltas: records.masteryDeltas ?? [],
      ...(struggle ? { struggle } : {}),
    };
  }
}

function freshStream(): StreamStruggle {
  return {
    gaps: 0,
    longestGapMs: 0,
    lastInWindowMs: undefined,
    burstItem: undefined,
    burstWrong: 0,
  };
}

// Registrar-derived material the caller composes into a Digest (doc 6 §4: "composes Digests
// from the raw event stream plus Registrar records"). v0.1 carries mastery deltas; struggle
// is a v0.2 view composed the same way — the record-shaped half (wrong-streaks, hint depth,
// immediate-reveal rate) the Registrar derives, merged with EventDigest's stream-shaped half.
export type DigestRecords = {
  masteryDeltas?: MasteryDelta[];
  struggle?: {
    wrongStreaks: { item: string; streak: number }[];
    hintDepth: { item: string; maxLevel: number }[];
    immediateRevealRate?: number;
  };
};

import type { AttemptOutcome, FsrsGrade, FsrsState, JudgeVerdict } from "@tuitor/schemas";
import {
  type Card,
  createEmptyCard,
  FSRS6_DEFAULT_DECAY,
  forgetting_curve,
  fsrs,
  type Grade,
  Rating,
  State,
} from "ts-fsrs";

// FSRS scheduling per plans/08: one short intraday learning step (10m), short-term
// (FSRS-6 same-day) heuristic on, FSRS defaults for initial difficulty. The scheduler
// instance is pure; the clock is injected by the caller (no ambient Date — ADR-0010).
const scheduler = fsrs({
  learning_steps: ["10m"],
  relearning_steps: ["10m"],
  enable_short_term: true,
});

const STATE_NAME = {
  [State.New]: "new",
  [State.Learning]: "learning",
  [State.Review]: "review",
  [State.Relearning]: "relearning",
} as const satisfies Record<State, FsrsState["state"]>;

const STATE_VALUE: Record<FsrsState["state"], State> = {
  new: State.New,
  learning: State.Learning,
  review: State.Review,
  relearning: State.Relearning,
};

const GRADE_RATING: Record<FsrsGrade, Grade> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
};

function cardToState(card: Card): FsrsState {
  return {
    due: card.due.toISOString(),
    stability: card.stability,
    difficulty: card.difficulty,
    scheduledDays: card.scheduled_days,
    learningSteps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    state: STATE_NAME[card.state],
    lastReview: card.last_review?.toISOString(),
  };
}

function stateToCard(s: FsrsState): Card {
  return {
    due: new Date(s.due),
    stability: s.stability,
    difficulty: s.difficulty,
    elapsed_days: 0,
    scheduled_days: s.scheduledDays,
    learning_steps: s.learningSteps,
    reps: s.reps,
    lapses: s.lapses,
    state: STATE_VALUE[s.state],
    last_review: s.lastReview ? new Date(s.lastReview) : undefined,
  };
}

// Grade-mapping (plans/08). Deterministic and self-asserted adapters map outcomes onto
// FSRS grades here; judged outcomes arrive as agent-submitted GradeReports and carry
// their grade directly. No adapter ever assigns Easy automatically — Easy comes only
// from the learner's explicit "too easy" action.
export function gradeFromOutcome(outcome: AttemptOutcome, hintsUsed: number): FsrsGrade {
  switch (outcome.adapter) {
    case "deterministic":
      if (!outcome.correct) return "again";
      return hintsUsed > 0 ? "hard" : "good";
    case "self_asserted":
      return outcome.selfGrade;
    case "judged":
      return outcome.report.fsrsGrade;
  }
}

// The judged adapter's grade mapping (plans/08; prerequisites §3): wrong → Again, gaps → Hard,
// solid → Good. Lives here beside gradeFromOutcome — the Grader's grade-mapping seam — so the daemon
// judge maps a verdict to a grade in one place and the Registrar still records an ordinary judged
// Signal. No adapter assigns Easy automatically (Easy is the learner's explicit "too easy" only).
const VERDICT_GRADE: Record<JudgeVerdict["verdict"], FsrsGrade> = {
  wrong: "again",
  gaps: "hard",
  solid: "good",
};
export function gradeFromVerdict(verdict: JudgeVerdict["verdict"]): FsrsGrade {
  return VERDICT_GRADE[verdict];
}

export function newCardState(nowMs: number): FsrsState {
  return cardToState(createEmptyCard(new Date(nowMs)));
}

// Schedule an item against a grade at `nowMs`. Pure: same inputs, same output.
export function schedule(prev: FsrsState | undefined, grade: FsrsGrade, nowMs: number): FsrsState {
  const card = prev ? stateToCard(prev) : createEmptyCard(new Date(nowMs));
  const next = scheduler.next(card, new Date(nowMs), GRADE_RATING[grade]);
  return cardToState(next.card);
}

// Live retrievability (plans/11 §2): probability of recall now, straight from the
// scheduler's memory model. A never-scheduled item has no evidence — returned as
// undefined so the caller renders it unexplored, never as zero.
export function retrievability(state: FsrsState | undefined, nowMs: number): number | undefined {
  if (!state) return undefined;
  return scheduler.get_retrievability(stateToCard(state), new Date(nowMs), false);
}

// The clock-ms at which this card's retrievability is predicted to fall below `threshold`
// (decay-aware planning, v0.4 exit #3). PURE — a closed-form inversion of the FSRS-6 forgetting
// curve R(t,S) = (1 + FACTOR·t/S)^DECAY, run off the STORED stability; no scheduler mutation, no
// network. Inverting R = threshold for the elapsed days t since lastReview gives
//   t = S·(threshold^(1/DECAY) − 1)/FACTOR,   FACTOR = 0.9^(1/DECAY) − 1
// the same retention→interval map FSRS uses to schedule (cross-checked against forgetting_curve in
// the unit test: R at t days equals threshold; retrievability hits 0.9 at exactly S days). DECAY is
// negated to the scheduler's stored sign, FACTOR uses that signed DECAY — byte-for-byte the
// computeDecayFactor the curve runs, so this inversion and the curve agree. Returns undefined when
// the card has no evidence (no lastReview), and the lastReview ms itself when the card is ALREADY
// below threshold (the drop is in the past, not the future) — so the caller never renders a future
// drop for a card that has already decayed.
const DROP_DECAY = -FSRS6_DEFAULT_DECAY;
const DROP_FACTOR = 0.9 ** (1 / DROP_DECAY) - 1;
export function predictedDropMs(
  state: FsrsState | undefined,
  threshold: number,
  nowMs: number,
): number | undefined {
  if (!state || state.lastReview === undefined) return undefined;
  const lastReviewMs = new Date(state.lastReview).getTime();
  const days = (state.stability * (threshold ** (1 / DROP_DECAY) - 1)) / DROP_FACTOR;
  const dropMs = lastReviewMs + days * 86_400_000;
  return dropMs < nowMs ? lastReviewMs : dropMs;
}

// Days from `nowMs` until this card's retrievability is predicted to fall below `threshold`,
// off predictedDropMs — 0 when it is already below (the drop is now or past), undefined with no
// evidence. The exported number the forecast formats; `forgetting_curve` cross-checks it in tests.
export function daysUntilDrop(
  state: FsrsState | undefined,
  threshold: number,
  nowMs: number,
): number | undefined {
  const dropMs = predictedDropMs(state, threshold, nowMs);
  if (dropMs === undefined) return undefined;
  return Math.max(0, (dropMs - nowMs) / 86_400_000);
}

// The FSRS-6 forgetting curve at `elapsedDays` for a given stability — re-exported so callers (and
// tests) can read predicted retrievability at a FUTURE time without a scheduler/Card round-trip.
export function curveRetrievability(elapsedDays: number, stability: number): number {
  return forgetting_curve(FSRS6_DEFAULT_DECAY, elapsedDays, stability);
}

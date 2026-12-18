import type { FsrsGrade, FsrsState } from "@tuitor/schemas";
import { type Card, createEmptyCard, fsrs, type Grade, Rating, State } from "ts-fsrs";

// FSRS scheduling of cards per plans/08: one short intraday learning step (10m), short-term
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

// Schedule a card against a grade at `nowMs` (a new card has no `prev`). Pure: same inputs, same
// output.
export function schedule(prev: FsrsState | undefined, grade: FsrsGrade, nowMs: number): FsrsState {
  const card = prev ? stateToCard(prev) : createEmptyCard(new Date(nowMs));
  const next = scheduler.next(card, new Date(nowMs), GRADE_RATING[grade]);
  return cardToState(next.card);
}

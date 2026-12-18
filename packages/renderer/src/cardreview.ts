import { fg, type StyledText } from "@opentui/core";
import type { DueCard, ReviewCardResult, Verdict } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import {
  changeLine,
  type LinePrefix,
  muted,
  OPTION_LETTERS,
  printQuestion,
  verdictLine,
} from "./lesson";
import type { Shell } from "./shell";
import { theme } from "./theme";

// `tuitor review` on screen (spec 12 §6.5): the due cards one at a time, as transcript lines like a
// lesson question. A multiple-choice card is answered by letter and graded by the daemon. A free card
// shows its model answer after the learner's try, and the learner grades it: y right, p partly, n not.
// No tutor runs: zero tokens.

const CARD: LinePrefix = {
  text: { chunks: [fg(theme.title)("card  › ")] } as StyledText,
  width: 8,
};
const MODEL: LinePrefix = {
  text: { chunks: [fg(theme.muted)("answer › ")] } as StyledText,
  width: 9,
};
const SELF_GRADE: Record<string, Verdict> = { y: "correct", p: "partial", n: "wrong" };

export type ReviewTally = { reviewed: number; right: number };

export class CardReview {
  private index = 0;
  // The learner's try at the open free card, while it waits for their own grade.
  private typed?: string;
  readonly tally: ReviewTally = { reviewed: 0, right: 0 };
  private finish: (tally: ReviewTally) => void = () => {};
  readonly done: Promise<ReviewTally>;

  constructor(
    private readonly shell: Shell,
    private readonly client: DispatchClient,
    private readonly cards: DueCard[],
  ) {
    this.done = new Promise((resolve) => {
      this.finish = resolve;
    });
  }

  start(): void {
    this.shell.printLine(
      muted(`review · ${this.cards.length} card(s) due · no tutor, zero tokens`),
    );
    this.ask();
  }

  // The composer's Enter: an answer to the open card, or the learner's own grade of a free card.
  async submit(text: string): Promise<void> {
    const card = this.cards[this.index];
    if (card === undefined) return;
    if (card.question.kind === "free" && this.typed === undefined) {
      this.shell.echoLearnerMessage(text);
      this.typed = text;
      this.shell.printLine(
        { chunks: [fg(theme.text)(card.question.modelAnswer)] } as StyledText,
        MODEL,
      );
      this.shell.printLine(muted("Were you right? y yes · p partly · n no"));
      this.shell.setPlaceholder("y / p / n");
      return;
    }
    const self = this.typed === undefined ? undefined : SELF_GRADE[text.trim().toLowerCase()];
    if (this.typed !== undefined && self === undefined) {
      this.shell.showNotice("Type y (right), p (partly) or n (not right).", "info");
      return;
    }
    const res = (
      await this.client.call({
        method: "reviewCard",
        params: {
          track: card.track,
          card: card.card,
          text: this.typed ?? text,
          ...(self ? { self } : {}),
        },
      })
    ).result;
    if (res.outcome !== "ok") {
      const why = res.outcome === "refusal" ? res.refusal.reason : res.error.message;
      this.shell.showNotice(`Not taken: ${why}`, "info");
      return;
    }
    const graded = res.value as ReviewCardResult;
    if (this.typed === undefined) this.shell.echoLearnerMessage(text);
    this.shell.printLine(verdictLine(graded.verdict));
    for (const c of graded.changes) this.shell.printLine(changeLine(c));
    this.tally.reviewed += 1;
    if (graded.verdict === "correct") this.tally.right += 1;
    this.typed = undefined;
    this.index += 1;
    this.ask();
  }

  private ask(): void {
    const card = this.cards[this.index];
    if (card === undefined) {
      this.shell.printLine(
        muted(`Review done: ${this.tally.reviewed} card(s), ${this.tally.right} right.`),
      );
      this.finish(this.tally);
      return;
    }
    this.shell.printLine(muted(`${card.topic} · ${card.label}`));
    printQuestion(this.shell, card.question, CARD);
    const last = OPTION_LETTERS[(card.question.options?.length ?? 1) - 1];
    this.shell.setPlaceholder(
      card.question.kind === "mcq"
        ? `type A–${last}`
        : "type your answer, then see the model answer",
    );
  }
}

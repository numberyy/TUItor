import { fg, type StyledText, type TextareaRenderable } from "@opentui/core";
import type { DueCard, ReviewCardParams, ReviewCardResult, Verdict } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { CodeBox } from "./codebox";
import {
  changeLine,
  type LinePrefix,
  muted,
  OPTION_LETTERS,
  printQuestion,
  printTestRun,
  verdictLine,
} from "./lesson";
import type { Shell } from "./shell";
import { theme } from "./theme";

// `tuitor review` on screen (spec 12 §6.5): the due cards one at a time, as transcript lines like a
// lesson question. A multiple-choice card is answered by letter and graded by the daemon. A code card
// opens its starter in an editor, and the daemon runs its tests on the code. A free card shows its
// model answer after the learner's try, and the learner grades it: y right, p partly, n not. No tutor
// runs: zero tokens.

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
  // The editor of the open code card.
  private code?: CodeBox;
  readonly tally: ReviewTally = { reviewed: 0, right: 0 };
  private finish: (tally: ReviewTally) => void = () => {};
  readonly done: Promise<ReviewTally>;

  constructor(
    private readonly shell: Shell,
    private readonly client: DispatchClient,
    private readonly cards: DueCard[],
    // Called after each graded card (the host's due counter).
    private readonly answered: (tally: ReviewTally) => void,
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

  // The textarea of the open code card's editor, if one is open (the host's Tab target).
  get codeEditor(): TextareaRenderable | undefined {
    return this.code?.editor;
  }

  // The composer's Enter: an answer to the open card, or the learner's own grade of a free card.
  async submit(text: string): Promise<void> {
    const card = this.cards[this.index];
    if (card === undefined) return;
    if (card.question.kind === "code") {
      this.shell.showNotice(
        "Write your code in the editor above, then press ctrl-s. Tab moves between the two.",
        "info",
      );
      return;
    }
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
    const graded = await this.review(card, {
      reply: { kind: "text", text: this.typed ?? text },
      ...(self ? { self } : {}),
    });
    if (typeof graded === "string") {
      this.shell.showNotice(`Not taken: ${graded}`, "info");
      return;
    }
    if (this.typed === undefined) this.shell.echoLearnerMessage(text);
    this.next(graded);
  }

  // The code card editor's ctrl-s. A refusal shows in the editor.
  private async submitCode(card: DueCard, code: string): Promise<void> {
    const graded = await this.review(card, { reply: { kind: "code", code } });
    if (typeof graded === "string") throw new Error(graded);
    if (this.code !== undefined) this.shell.unmount(this.code.id);
    this.code = undefined;
    this.shell.echoLearnerMessage(code);
    this.next(graded);
  }

  // Send one answer; the result, or why it was not taken.
  private async review(
    card: DueCard,
    answer: Pick<ReviewCardParams, "reply" | "self">,
  ): Promise<ReviewCardResult | string> {
    const res = (
      await this.client.call({
        method: "reviewCard",
        params: { track: card.track, card: card.card, ...answer },
      })
    ).result;
    if (res.outcome === "ok") return res.value as ReviewCardResult;
    return res.outcome === "refusal" ? res.refusal.reason : res.error.message;
  }

  // Show the grade of the open card, then ask the next one.
  private next(graded: ReviewCardResult): void {
    const card = this.cards[this.index];
    this.shell.printLine(verdictLine(graded.verdict));
    if (card !== undefined && graded.run !== undefined)
      printTestRun(this.shell, card.question, graded.run);
    for (const c of graded.changes) this.shell.printLine(changeLine(c));
    this.tally.reviewed += 1;
    if (graded.verdict === "correct") this.tally.right += 1;
    this.typed = undefined;
    this.index += 1;
    this.answered(this.tally);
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
    const task = card.question.code;
    if (task !== undefined) {
      this.code = new CodeBox(
        this.shell.renderer,
        `code-card-${this.index}`,
        task,
        this.client,
        (code) => this.submitCode(card, code),
      );
      this.shell.mountFocus(this.code);
      this.shell.setPlaceholder("write your code above, ctrl-s to submit");
      return;
    }
    this.shell.focusInput();
    const last = OPTION_LETTERS[(card.question.options?.length ?? 1) - 1];
    this.shell.setPlaceholder(
      card.question.kind === "mcq"
        ? `type A–${last}`
        : "type your answer, then see the model answer",
    );
  }
}

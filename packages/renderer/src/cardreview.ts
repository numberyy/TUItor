import { fg, StyledText, type TextareaRenderable } from "@opentui/core";
import type {
  DueCard,
  Question,
  ReviewCardParams,
  ReviewCardResult,
  Verdict,
} from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { CODE_KEYS, CodeBox } from "./codebox";
import {
  OPTION_LETTERS,
  optionText,
  printChange,
  printQuestion,
  printTestRun,
  printVerdict,
  proseParts,
} from "./lesson";
import type { Shell } from "./shell";
import { headerLine } from "./skillmap";
import { keyHints, muted, prose, theme } from "./theme";

// `tuitor review` on screen (spec 12 §6.5): the due cards one at a time, as transcript lines like a
// lesson question. A multiple-choice card is answered by letter and graded by the daemon. A code card
// opens its starter in an editor, and the daemon runs its tests on the code. A free card shows its
// model answer after the learner's try, and the learner grades it: y right, p partly, n not. No tutor
// runs: zero tokens. After the last card the screen stays, with its result, until the learner quits.

const SELF_GRADE: Record<string, Verdict> = { y: "correct", p: "partial", n: "wrong" };

export type ReviewTally = { reviewed: number; right: number };

export class CardReview {
  private index = 0;
  // The learner's try at the open free card, while it waits for their own grade.
  private typed?: string;
  // The open card's block on screen: its bar is bright until the learner answers it.
  private block?: { settle: () => void };
  // The editor of the open code card.
  private code?: CodeBox;
  readonly tally: ReviewTally = { reviewed: 0, right: 0 };

  constructor(
    private readonly shell: Shell,
    private readonly client: DispatchClient,
    private readonly cards: DueCard[],
    // Called after each graded card (the host's due counter).
    private readonly answered: (tally: ReviewTally) => void,
  ) {}

  start(): void {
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
        "Write your code in the editor above, then press ctrl-s. Esc leaves the editor; Tab enters it.",
        "info",
      );
      return;
    }
    if (card.question.kind === "free" && this.typed === undefined) {
      this.echo(text);
      this.typed = text;
      const rubricLines =
        card.question.rubric && card.question.rubric.length > 0
          ? [muted(""), muted("Criteria"), ...card.question.rubric.map((r) => prose(`• ${r}`))]
          : [];
      this.shell.printBlock([
        muted("Model answer"),
        ...proseParts(card.question.modelAnswer),
        ...rubricLines,
        muted(""),
        new StyledText([
          fg(theme.text)("Were you right?   "),
          ...keyHints([
            ["y", "yes"],
            ["p", "partly"],
            ["n", "no"],
          ]).chunks,
        ]),
      ]);
      this.shell.setPlaceholder("Type y, p or n");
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
    if (this.typed === undefined) this.echo(text);
    this.next(graded);
  }

  // The code card editor's ctrl-s. A refusal shows in the editor.
  private async submitCode(card: DueCard, code: string): Promise<void> {
    const graded = await this.review(card, { reply: { kind: "code", code } });
    if (typeof graded === "string") throw new Error(graded);
    if (this.code !== undefined) this.shell.unmount(this.code.id);
    this.code = undefined;
    this.echo({ code, language: card.question.code?.language });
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

  private echo(answer: string | { code: string; language?: string }): void {
    this.block?.settle();
    this.shell.echoLearnerMessage(answer);
  }

  // Show the grade of the open card, then ask the next one.
  private next(graded: ReviewCardResult): void {
    const card = this.cards[this.index];
    printVerdict(this.shell, graded.verdict);
    if (card !== undefined && graded.run !== undefined)
      printTestRun(this.shell, card.question, graded.run);
    if (card !== undefined && graded.verdict !== "correct") this.printRightAnswer(card.question);
    for (const c of graded.changes) printChange(this.shell, c);
    this.tally.reviewed += 1;
    if (graded.verdict === "correct") this.tally.right += 1;
    this.typed = undefined;
    this.index += 1;
    this.answered(this.tally);
    this.ask();
  }

  // After a miss: with no right answer on the screen, a wrong option can stay in the learner's memory.
  // A free card showed its model answer before the learner graded it.
  private printRightAnswer(q: Question): void {
    if (q.kind === "free") return;
    this.shell.printLine(muted("The right answer:"));
    this.shell.printLine(
      q.kind === "code"
        ? { code: q.modelAnswer, language: q.code?.language }
        : optionText(q, q.answerIndex ?? 0),
    );
  }

  private ask(): void {
    const card = this.cards[this.index];
    const place = `card ${Math.min(this.index + 1, this.cards.length)} of ${this.cards.length}`;
    this.shell.setHeading(
      headerLine(this.shell.renderer, "Review", card ? `${place} · no tutor, zero tokens` : "done"),
    );
    if (card === undefined) {
      this.shell.printBlock([
        prose(`Review done: ${this.tally.right} of ${this.tally.reviewed} right.`, true),
      ]);
      this.shell.focusInput();
      this.shell.setPlaceholder("Review done. Press tab, then q to quit");
      return;
    }
    this.block = printQuestion(this.shell, card.question, `${card.topic} · ${card.label}`);
    const task = card.question.code;
    if (task !== undefined) {
      this.code = new CodeBox(
        this.shell.renderer,
        `code-card-${this.index}`,
        task,
        this.client,
        (code) => this.submitCode(card, code),
      );
      this.shell.mountFocus(this.code, CODE_KEYS);
      this.shell.setPlaceholder("Write your code above");
      return;
    }
    this.shell.focusInput();
    const last = OPTION_LETTERS[(card.question.options?.length ?? 1) - 1];
    this.shell.setPlaceholder(
      card.question.kind === "mcq"
        ? `Type A–${last}`
        : "Type your answer, then see the model answer",
    );
  }
}

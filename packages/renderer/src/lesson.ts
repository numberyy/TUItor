import {
  BoxRenderable,
  bold,
  fg,
  type StyledText,
  type TextareaRenderable,
  TextRenderable,
} from "@opentui/core";
import type {
  AnswerParams,
  ConceptLevel,
  Exchange,
  LevelChange,
  LoopPhase,
  Question,
  Reply,
  TestRun,
  TrackState,
} from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { CodeBox } from "./codebox";
import type { Shell } from "./shell";
import { theme } from "./theme";

// The Socratic lesson on screen (spec 12 §6.6): the skill map in the panel on top, and the exchanges as
// lines in the transcript: the tutor's explanation and question, the learner's reply, the verdict, and
// a line for each level that changed. A question the app asks again from a card (a re-test) says so;
// an answer from `tuitor review` shows as one line. The start of the final test and the end of the
// course show once. Everything comes from the daemon's TrackState: the one pull when the screen opens
// and the `track` op each tutorTurn or answer pushes. The composer sends the learner's text through
// the `answer` route; an open code question has its editor on the stage, which sends the code. An
// `ask` sitting has no exchanges: its lines are the learner's questions (echoed here) and the tutor's
// `text` answers.

export const OPTION_LETTERS = "ABCDE";
// A line prefix: the tutor's lines carry one, and their text wraps under itself.
export type LinePrefix = { text: StyledText; width: number };
const TUTOR: LinePrefix = {
  text: { chunks: [fg(theme.title)("tutor › ")] } as StyledText,
  width: 8,
};
export const INDENT: LinePrefix = {
  text: { chunks: [fg(theme.text)("")] } as StyledText,
  width: 8,
};

export class Lesson {
  private state?: TrackState;
  // The highest turn whose question, reply and verdict are on screen. Each push carries the whole
  // state, so a line is printed only for a turn past its mark. A review row moves only the question
  // mark: a lesson question asked before it may still get its reply.
  private readonly shown = { question: 0, reply: 0, verdict: 0 };
  // The phase whose opening line is on screen (the final test, or the end of the course).
  private phaseShown?: LoopPhase;
  // The turn of the open question, and the editor when it is a code question.
  private openTurn?: number;
  private code?: CodeBox;

  constructor(
    private readonly shell: Shell,
    private readonly client: DispatchClient,
  ) {}

  // Paint one TrackState. The pull and the pushes arrive on different queues, so a state older than the
  // one on screen is dropped: its `owed` would start a thinking line that nothing ends.
  apply(state: TrackState, changes: LevelChange[]): void {
    if (this.state && progressOf(state) < progressOf(this.state)) return;
    this.state = state;
    for (const e of state.exchanges) if (e.turn <= this.shown.question) this.printAnswer(e);
    for (const c of changes) this.shell.printLine(changeLine(c));
    for (const e of state.exchanges) {
      if (e.turn <= this.shown.question) continue;
      if (e.phase === "review") {
        this.printReview(e, state);
        continue;
      }
      if (e.phase !== "final") this.phaseShown = undefined;
      else if (this.phaseShown !== "final") this.printPhase(state, "final");
      this.printQuestion(e);
      this.printAnswer(e);
    }
    if (state.phase === "done" && this.phaseShown !== "done") this.printPhase(state, "done");
    const teach = state.posture === "teach";
    if (teach && state.concepts.length > 0) {
      this.shell.setPanel(this.panel(state), state.concepts.length + 2);
    } else {
      this.shell.setPanel(undefined);
    }
    this.shell.setThinking(teach && state.owed);
    this.shell.setPlaceholder(placeholderOf(state));
    this.syncOpen(state);
  }

  // The textarea of the open code question's editor, if one is open (the host's Tab target).
  get codeEditor(): TextareaRenderable | undefined {
    return this.code?.editor;
  }

  // When the open question changes, focus where the learner answers it: a code question's editor,
  // mounted on the stage until the question has its reply, else the composer. So text typed after a
  // key of the neutral state (r, p) goes to the composer, not to the keys.
  private syncOpen(state: TrackState): void {
    const open = openOf(state);
    if (open?.turn === this.openTurn) return;
    this.openTurn = open?.turn;
    if (this.code !== undefined) this.shell.unmount(this.code.id);
    this.code = undefined;
    const task = open?.question.code;
    if (open === undefined || task === undefined) {
      this.shell.focusInput();
      return;
    }
    this.code = new CodeBox(this.shell.renderer, `code-${open.turn}`, task, this.client, (code) =>
      this.send({ kind: "code", code }, code),
    );
    this.shell.mountFocus(this.code);
  }

  // False in an `ask` sitting: it has no plan, so the lesson keys (progress, just tell me) do nothing.
  get teaching(): boolean {
    return this.state?.posture !== "answer";
  }

  // A tutor message that is not a turn: the answer in an `ask` sitting, or why a turn failed.
  text(text: string): void {
    this.tutorSays(text);
    this.shell.setThinking(false);
  }

  // The composer's Enter. "show progress" prints the map; "just tell me" asks the tutor to explain.
  async submit(text: string): Promise<void> {
    if (/^show progress$/i.test(text)) {
      this.showProgress();
      return;
    }
    const answer: AnswerParams = /^just tell me[.!]?$/i.test(text)
      ? { kind: "tellMe" }
      : { kind: "text", text };
    await this.send(answer, text);
  }

  async tellMe(): Promise<void> {
    await this.send({ kind: "tellMe" }, "just tell me");
  }

  showProgress(): void {
    const state = this.state;
    if (!state || state.concepts.length === 0) {
      this.shell.printLine(muted("No skill map yet: the tutor has not set the plan."));
      return;
    }
    this.shell.printLine(muted(`progress · ${phaseText(state)} · target ${state.targetLevel}`));
    const width = labelWidth(state.concepts);
    for (const c of state.concepts) this.shell.printLine(mapRow(c, width, currentOf(state)));
  }

  private async send(answer: AnswerParams, typed: string): Promise<void> {
    const ask = this.state?.posture === "answer";
    if (ask) {
      this.shell.echoLearnerMessage(typed);
      this.shell.setThinking(true);
    }
    const res = (await this.client.call({ method: "answer", params: answer })).result;
    if (res.outcome === "refusal") {
      this.shell.showNotice(`Not sent: ${res.refusal.reason}`, "error");
      return;
    }
    if (res.outcome === "error") {
      this.shell.showNotice(`Not sent: ${res.error.message}`, "error");
      return;
    }
    if (!ask && (res.value as { recorded: boolean }).recorded === false) {
      this.shell.showNotice(
        `"${typed}" was not taken as an answer: no question is open. The tutor is asked to go on.`,
        "info",
      );
      this.shell.setThinking(true);
    }
  }

  private printPhase(state: TrackState, phase: "final" | "done"): void {
    this.phaseShown = phase;
    if (phase === "final") {
      this.shell.printLine(
        muted("final test · one question per concept, then one that joins them · no teaching"),
      );
      return;
    }
    this.shell.printLine(
      { chunks: [bold(fg(theme.correct)("Course complete."))] } as StyledText,
      TUTOR,
    );
    this.showProgress();
    for (const w of state.weakest) {
      const seen = w.misconceptions.length > 0 ? ` (${w.misconceptions.join("; ")})` : "";
      this.shell.printLine(muted(`weakest · ${w.label}: ${w.misses} miss(es)${seen}`));
    }
    this.shell.printLine(muted("Your cards come back in  tuitor review."));
  }

  private printReview(e: Exchange, state: TrackState): void {
    const label = state.concepts.find((c) => c.id === e.question.concept)?.label;
    const verdict = e.verdict === "correct" ? "✓" : e.verdict === undefined ? "·" : "✗";
    this.shell.printLine(muted(`review · ${label ?? e.question.concept} ${verdict}`));
    this.shown.question = e.turn;
  }

  private printQuestion(e: Exchange): void {
    if (e.retestOf !== undefined) this.shell.printLine(muted("a question from earlier (re-test)"));
    if (e.explain) this.tutorSays(e.explain);
    printQuestion(this.shell, e.question, e.explain ? INDENT : TUTOR);
    this.shown.question = e.turn;
  }

  private tutorSays(text: string): void {
    this.shell.printLine({ chunks: [fg(theme.text)(text)] } as StyledText, TUTOR);
  }

  private printAnswer(e: Exchange): void {
    if (e.phase === "review") return;
    if (e.reply && e.turn > this.shown.reply) {
      this.shell.echoLearnerMessage(replyText(e.reply));
      this.shown.reply = e.turn;
    }
    if (e.verdict && e.turn > this.shown.verdict) {
      this.shell.printLine(verdictLine(e.verdict, e.misconception));
      if (e.reply?.kind === "code") printTestRun(this.shell, e.question, e.reply.run);
      this.shown.verdict = e.turn;
    }
  }

  private panel(state: TrackState): BoxRenderable {
    const box = new BoxRenderable(this.shell.renderer, {
      id: "skill-map",
      border: true,
      borderColor: theme.border,
      title: `${state.topic} · ${phaseText(state)} · target ${state.targetLevel}`,
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
    });
    const width = labelWidth(state.concepts);
    for (const c of state.concepts) {
      box.add(
        new TextRenderable(this.shell.renderer, {
          wrapMode: "none",
          flexShrink: 0,
          content: mapRow(c, width, currentOf(state)),
        }),
      );
    }
    return box;
  }
}

// A question as transcript lines: its text after `prefix`, then its options lettered A–E, or the tests
// a code answer must pass.
export function printQuestion(shell: Shell, q: Question, prefix: LinePrefix): void {
  shell.printLine({ chunks: [bold(fg(theme.text)(q.text))] } as StyledText, prefix);
  (q.options ?? []).forEach((option, i) => {
    shell.printLine(
      { chunks: [fg(theme.text)(`${OPTION_LETTERS[i]}) ${option}`)] } as StyledText,
      INDENT,
    );
  });
  if (q.code === undefined) return;
  shell.printLine(muted("tests the app runs on your code:"), INDENT);
  for (const test of q.code.tests) shell.printLine(muted(`  ${test}`), INDENT);
}

// The result of a code answer's tests: how many passed, and the tests it failed (or why the code did
// not run).
export function printTestRun(shell: Shell, q: Question, run: TestRun): void {
  if (run.error !== undefined) {
    shell.printLine(muted(`your code did not run: ${run.error}`), INDENT);
    return;
  }
  const passed = run.passed.filter(Boolean).length;
  shell.printLine(muted(`${passed} of ${run.passed.length} tests pass`), INDENT);
  (q.code?.tests ?? []).forEach((test, i) => {
    if (run.passed[i] !== true) shell.printLine(muted(`  ✗ ${test}`), INDENT);
  });
}

export function replyText(reply: Reply): string {
  if (reply.kind === "tellMe") return "just tell me";
  return reply.kind === "code" ? reply.code : reply.text;
}

// How far the loop has moved: turns, then whether the last turn has its reply and its verdict.
function progressOf(state: TrackState): number {
  const last = state.exchanges.at(-1);
  return state.turns * 4 + (last?.reply ? 2 : 0) + (last?.verdict ? 1 : 0);
}

// The lesson question waiting for the learner's reply, if one is.
function openOf(state: TrackState): Exchange | undefined {
  if (state.posture === "answer" || state.owed || state.phase === "done") return undefined;
  return state.exchanges.findLast((e) => e.phase !== "review");
}

// The concept of the open question, if one is open.
function currentOf(state: TrackState): string | undefined {
  return openOf(state)?.question.concept;
}

function phaseText(state: TrackState): string {
  switch (state.phase) {
    case "placement":
      return `placement ${state.placement.asked}/${state.placement.length}`;
    case "final":
      return `final test ${state.final.asked}/${state.final.length}`;
    case "done":
      return "complete";
    case "teach":
      return "teach";
    case "start":
      return "planning";
  }
}

function placeholderOf(state: TrackState): string {
  if (state.posture === "answer") return "ask a question…";
  if (state.phase === "done") return "the course is complete · tab, then q to quit";
  const open = openOf(state)?.question;
  if (!open) return "wait for the next question…";
  if (open.kind === "code") return 'write your code above, ctrl-s to submit · "just tell me"';
  if (open.kind === "mcq") {
    const last = OPTION_LETTERS[(open.options?.length ?? 1) - 1];
    return `type A–${last}, or say what you think · "just tell me"`;
  }
  return `type your answer · "just tell me"`;
}

export function labelWidth(concepts: ConceptLevel[]): number {
  return Math.min(28, Math.max(...concepts.map((c) => c.label.length)));
}

export function mapRow(c: ConceptLevel, width: number, current?: string): StyledText {
  const label = c.label.length > width ? `${c.label.slice(0, width - 1)}…` : c.label.padEnd(width);
  // A placement level not yet confirmed shows as "3?"; the bar shows it too.
  const shown = c.provisional ?? c.level;
  const bar = `${"▓".repeat(shown)}${"░".repeat(5 - shown)}`;
  const level = c.provisional !== undefined ? `${c.provisional}?  ` : `${c.level}/5`;
  const here = c.id === current;
  return {
    chunks: [
      here ? bold(fg(theme.text)(label)) : fg(theme.text)(label),
      fg(theme.accent)(`  ${bar} `),
      fg(c.provisional !== undefined ? theme.muted : theme.text)(level),
      ...(here ? [fg(theme.accent)("  ◀ now")] : []),
    ],
  } as StyledText;
}

export function muted(text: string): StyledText {
  return { chunks: [fg(theme.muted)(text)] } as StyledText;
}

export function verdictLine(verdict: Exchange["verdict"], misconception?: string): StyledText {
  const head =
    verdict === "correct"
      ? fg(theme.correct)("✓ right")
      : verdict === "partial"
        ? fg(theme.accent)("~ partly right")
        : fg(theme.wrong)("✗ not right");
  return {
    chunks: [head, ...(misconception ? [fg(theme.muted)(` · ${misconception}`)] : [])],
  } as StyledText;
}

export function changeLine(c: LevelChange): StyledText {
  const from = Number.parseInt(c.from, 10);
  const to = Number.parseInt(c.to, 10);
  const arrow = to > from ? "▲" : to < from ? "▼" : "•";
  return muted(`${arrow} ${c.label}: level ${c.from} → ${c.to}`);
}

import { bold, fg, StyledText, type TextareaRenderable, type TextChunk } from "@opentui/core";
import type {
  AnswerParams,
  Exchange,
  LevelChange,
  LoopPhase,
  Picture,
  Question,
  Reply,
  TestRun,
  TrackState,
  Verdict,
} from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { CODE_KEYS, CodeBox } from "./codebox";
import { splitFencedCode } from "./highlight";
import type { Block, Content, Shell } from "./shell";
import {
  headerLine,
  LEVEL_SKILL,
  labelWidth,
  mapColumn,
  mapLine,
  mapRow,
  phaseText,
} from "./skillmap";
import { muted, prose, theme } from "./theme";

// The Socratic lesson on screen (spec 12 §6.6): the skill map in the shell's heading, and the exchanges
// in the transcript: the tutor's explanation and question, the learner's reply, the verdict, and
// a line for each level that changed. A question the app asks again from a card (a re-test) says so. The
// start of the final test and the end of the course show once. Everything comes from the daemon's
// TrackState: the one pull when the screen opens and the `track` op each tutorTurn or answer pushes. The
// composer sends the learner's text through the `answer` route, with the turn of the question on screen;
// an open code question has its editor on the stage, which sends the code. A
// message during a code question takes the unfinished code with it, because the editor closes with the
// question; when the learner quits, the daemon keeps that code. Enter with no text opens the next step
// of a question's solution, in the block of the question. An `ask` sitting has no exchanges: its
// lines are the learner's questions (echoed here) and the tutor's `text` answers.

export const OPTION_LETTERS = "ABCDE";

export class Lesson {
  private state?: TrackState;
  // The highest turn whose question, reply and verdict are on screen. Each push carries the whole
  // state, so a line is printed only for a turn past its mark.
  private readonly shown = { question: 0, reply: 0, verdict: 0 };
  // How many in-place clarifications have been printed for each turn number.
  private readonly clarShown = new Map<number, number>();
  // The phase whose opening line is on screen (a new course, the final test, the end of the course).
  private phaseShown?: LoopPhase;
  // The last question block on screen, with the steps of its solution that it shows: its bar is bright
  // until the learner answers it.
  private block?: Block & { turn: number; steps: number };
  // The turn of the open question, and the editor when it is a code question.
  private openTurn?: number;
  private code?: CodeBox;
  // The question that the learner's last answer went to. Until its reply is on screen, Enter with no text
  // (a key pressed twice) opens no step.
  private answeredTurn?: number;

  constructor(
    private readonly shell: Shell,
    private readonly client: DispatchClient,
  ) {}

  // Paint one TrackState. The pull and the pushes arrive on different queues, so a state older than the
  // one on screen is dropped: its `owed` would start a thinking line that nothing ends.
  apply(state: TrackState, changes: LevelChange[]): void {
    if (this.state && progressOf(state) < progressOf(this.state)) return;
    this.state = state;
    for (const e of state.exchanges) {
      if (e.turn > this.shown.question) continue;
      this.printClarifications(e);
      this.printSteps(e);
      this.printAnswer(e);
    }
    for (const c of changes) printChange(this.shell, c);
    for (const e of state.exchanges) {
      if (e.turn <= this.shown.question) continue;
      if (e.turnKind !== "closing") {
        if (e.phase !== "final" && e.phase !== "capstone") this.phaseShown = undefined;
        else if (this.phaseShown !== e.phase) this.printPhase(state, e.phase);
      }
      this.printExchange(e, state);
      this.printClarifications(e);
      this.printAnswer(e);
    }
    const teach = state.posture === "teach";
    if (state.phase === "done" && this.phaseShown !== "done") this.printPhase(state, "done");
    if (teach && state.phase === "start" && this.phaseShown !== "start") {
      this.printPhase(state, "start");
    }
    const { renderer } = this.shell;
    const current = currentOf(state);
    if (teach) {
      this.shell.setHeading(
        mapLine(renderer, state, current),
        mapColumn(renderer, state, this.shell.sidebarTextWidth(), current),
      );
    } else {
      this.shell.setHeading(headerLine(renderer, "Quick question", "nothing is recorded"));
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
    const task = open?.question?.code;
    if (open === undefined || task === undefined) {
      this.shell.focusInput();
      return;
    }
    this.code = new CodeBox(
      this.shell.renderer,
      `code-${open.turn}`,
      task,
      this.client,
      (code) => this.send({ kind: "code", code }, code),
      open.draft,
    );
    this.shell.mountFocus(this.code, CODE_KEYS);
  }

  // The learner quits: the daemon keeps the code in the editor with its open question, unless it holds
  // that code already. Call it before the screen closes, because the editor goes with the screen.
  async keepDraft(): Promise<void> {
    const open = this.state && openOf(this.state);
    const code = this.code?.draft;
    if (this.code === undefined || open === undefined || code === open.draft) return;
    const params = { turn: open.turn, ...(code === undefined ? {} : { code }) };
    const { result } = await this.client.call({ method: "saveDraft", params });
    if (result.outcome === "refusal") throw new Error(result.refusal.reason);
    if (result.outcome === "error") throw new Error(result.error.message);
  }

  // False in an `ask` sitting: it has no plan, so the lesson keys (progress, just tell me) do nothing.
  get teaching(): boolean {
    return this.state?.posture !== "answer";
  }

  // A tutor message that is not a turn: the answer in an `ask` sitting, or why a turn failed.
  text(text: string): void {
    this.shell.printBlock(proseParts(text));
    this.shell.setThinking(false);
  }

  // The composer's Enter. "show progress" prints the map; "/focus <concept>" or "/unfocus" steers
  // concept order; "? <question>" asks a quick side clarification without closing an open question
  // or code editor (counted as prompted on this turn); "just tell me" asks the tutor to explain.
  async submit(text: string): Promise<void> {
    if (/^show progress$/i.test(text)) {
      this.showProgress();
      return;
    }
    if (this.teaching && /^\/unfocus$/i.test(text)) {
      await this.setFocus(null);
      return;
    }
    const lowerText = text.toLowerCase();
    if (this.teaching && (lowerText.startsWith("/focus ") || lowerText.startsWith("/focus\t"))) {
      const arg = text.slice("/focus".length).trim();
      if (arg.length > 0) {
        if (/^(all|none|clear)$/i.test(arg)) {
          await this.setFocus(null);
          return;
        }
        const concepts = this.state?.concepts ?? [];
        const lower = arg.toLowerCase();
        const hit =
          concepts.find((c) => c.id.toLowerCase() === lower) ??
          concepts.find(
            (c) => c.label.toLowerCase().includes(lower) || c.id.toLowerCase().includes(lower),
          );
        if (!hit) {
          this.shell.showNotice(
            `No concept matches "${arg}". Concepts: ${concepts.map((c) => c.id).join(", ") || "none yet"}`,
            "error",
          );
          return;
        }
        await this.setFocus(hit.id, hit.label);
        return;
      }
    }
    if (this.teaching && (lowerText.startsWith("/pref ") || lowerText.startsWith("/pref\t"))) {
      const rule = text.slice("/pref".length).trim();
      if (rule.length > 0) {
        await this.savePref(rule);
        return;
      }
    }
    if (this.teaching && (lowerText.startsWith("/read ") || lowerText.startsWith("/read\t"))) {
      const rawPath = text.slice("/read".length).trim();
      if (rawPath.length > 0) {
        await this.allowLocalPath(rawPath);
        return;
      }
    }
    if (this.teaching && (text.startsWith("? ") || text.startsWith("?\t"))) {
      const sideQ = text.slice(1).trim();
      if (sideQ.length > 0) {
        await this.askSide(sideQ);
        return;
      }
    }
    const answer: AnswerParams = /^just tell me[.!]?$/i.test(text)
      ? { kind: "tellMe" }
      : { kind: "text", text };
    await this.send(answer, text);
  }

  private async setFocus(concept: string | null, label?: string): Promise<void> {
    const res = (await this.client.call({ method: "setFocus", params: { concept } })).result;
    if (res.outcome !== "ok") {
      const why = res.outcome === "refusal" ? res.refusal.reason : res.error.message;
      this.shell.showNotice(`Focus not changed: ${why}`, "error");
      return;
    }
    this.shell.showNotice(
      concept === null
        ? "Focus cleared — tutor will pick the lowest concept."
        : `Focused on ${label ?? concept} (${concept}) until it reaches target level.`,
      "info",
    );
  }

  private async savePref(rule: string): Promise<void> {
    const res = (
      await this.client.call({ method: "savePreference", params: { scope: "global", rule } })
    ).result;
    if (res.outcome !== "ok") {
      const why = res.outcome === "refusal" ? res.refusal.reason : res.error.message;
      this.shell.showNotice(`Preference not saved: ${why}`, "error");
      return;
    }
    this.shell.showNotice(`Saved preference: ${rule}`, "info");
  }

  private async allowLocalPath(path: string): Promise<void> {
    const res = (await this.client.call({ method: "allowPath", params: { path } })).result;
    if (res.outcome !== "ok") {
      const why = res.outcome === "refusal" ? res.refusal.reason : res.error.message;
      this.shell.showNotice(`Path not allowed: ${why}`, "error");
      return;
    }
    const granted = (res.value as { path?: string })?.path ?? path;
    this.shell.showNotice(`Allowed local path for this session (read-only): ${granted}`, "info");
  }

  private async askSide(question: string): Promise<void> {
    const draft = this.code?.draft;
    const res = (
      await this.client.call({
        method: "sideQuestion",
        params: { question, ...(draft !== undefined ? { draft } : {}) },
      })
    ).result;
    if (res.outcome !== "ok") {
      const why = res.outcome === "refusal" ? res.refusal.reason : res.error.message;
      this.shell.showNotice(`Not sent: ${why}`, "error");
      return;
    }
    this.shell.echoLearnerMessage(`? ${question}`);
    this.shell.setThinking(true);
  }

  // The composer's Enter with no text: open the next step of the solution, if the learner can.
  async nextStep(): Promise<void> {
    const open = this.state && openOf(this.state);
    const step = open && stepToOpen(open);
    if (open === undefined || step === undefined || open.turn === this.answeredTurn) return;
    const params = { turn: open.turn, step };
    const res = (await this.client.call({ method: "showStep", params })).result;
    if (res.outcome === "refusal")
      this.shell.showNotice(`No step opened: ${res.refusal.reason}`, "error");
    else if (res.outcome === "error")
      this.shell.showNotice(`No step opened: ${res.error.message}`, "error");
  }

  async tellMe(): Promise<void> {
    await this.send({ kind: "tellMe" }, "just tell me");
  }

  showProgress(): void {
    const state = this.state;
    if (!state || state.concepts.length === 0) {
      this.shell.printLine(muted("No skill map yet: the tutor has not set the plan."), {
        gap: true,
      });
      return;
    }
    this.shell.printLine(muted(phaseText(state)), { gap: true });
    for (const row of this.mapRows(state)) this.shell.printLine(row);
  }

  // The whole skill map, for the transcript.
  private mapRows(state: TrackState): StyledText[] {
    const width = labelWidth(state.concepts, Math.min(40, this.shell.renderer.width - 22));
    return state.concepts.map((c) => mapRow(c, width, state.targetLevel, currentOf(state)));
  }

  private async send(answer: AnswerParams, typed: string): Promise<void> {
    const ask = this.state?.posture === "answer";
    if (ask) {
      this.shell.echoLearnerMessage(typed);
      this.shell.setThinking(true);
    }
    const turn = this.openTurn;
    const code = this.code?.draft;
    const language = this.state ? openOf(this.state)?.question?.code?.language : undefined;
    const draft = answer.kind === "code" ? undefined : code;
    const params = { ...answer, turn, draft };
    this.answeredTurn = turn;
    const res = (await this.client.call({ method: "answer", params })).result;
    if (res.outcome !== "ok") {
      this.answeredTurn = undefined;
      const why = res.outcome === "refusal" ? res.refusal.reason : res.error.message;
      this.shell.showNotice(`Not sent: ${why}`, "error");
      if (this.openTurn !== turn && code !== undefined) this.printUnsent(code, language);
      return;
    }
    const val = res.value as { recorded: boolean; side?: boolean; queued?: boolean };
    if (!ask && val.recorded === false) {
      this.answeredTurn = undefined;
      if (val.side) {
        this.shell.echoLearnerMessage(typed);
        this.shell.setThinking(true);
      } else if (val.queued) {
        this.shell.echoLearnerMessage(typed);
        this.shell.showNotice("Queued for the tutor's next turn.", "info");
        this.shell.setThinking(true);
      } else {
        this.shell.showNotice(
          `"${typed}" was not taken as an answer: no question is open. The tutor is asked to go on.`,
          "info",
        );
        this.shell.setThinking(true);
      }
    }
  }

  // The code in an editor that closed with its question.
  private printUnsent(code: string, language?: string): void {
    this.shell.printLine(muted("Your code (not submitted, so not graded):"));
    this.shell.printLine({ code, language });
  }

  private printPhase(state: TrackState, phase: "start" | "capstone" | "final" | "done"): void {
    this.phaseShown = phase;
    if (phase === "start") {
      this.shell.printBlock([
        prose(
          "Planning your course — teaching starts directly at your level, with no forced placement quiz.",
          true,
        ),
        muted(""),
        prose(
          "Ask any question, steer the style (e.g. `teach me visually`), or type `just tell me` at any time.",
        ),
      ]);
      return;
    }
    if (phase === "capstone") {
      this.shell.printLine(
        muted(
          'All concepts reached target level — one unassisted synthesis question to finish (or say "I\'m done" to wrap up).',
        ),
        { gap: true },
      );
      return;
    }
    if (phase === "final") {
      this.shell.printLine(
        muted("Final test: one question per concept, then one that joins them. No teaching."),
        { gap: true },
      );
      return;
    }
    this.shell.printBlock([
      new StyledText([bold(fg(theme.correct)("Course complete."))]),
      ...this.mapRows(state),
      ...state.weakest.map((w) => {
        const seen = w.misconceptions.length > 0 ? ` (${w.misconceptions.join("; ")})` : "";
        return new StyledText([
          fg(theme.muted)("Weakest: "),
          fg(theme.text)(w.label),
          fg(theme.muted)(`, ${w.misses} ${w.misses === 1 ? "miss" : "misses"}${seen}`),
        ]);
      }),
      prose("Your cards come back in `tuitor review`."),
    ]);
  }

  private printExchange(e: Exchange, state: TrackState): void {
    if (e.turnKind === "closing") {
      const parts: Content[] = [muted("Closing note")];
      if (e.explain) parts.push(...proseParts(e.explain));
      if (e.explainPicture) parts.push(muted(""), { picture: e.explainPicture });
      this.shell.printBlock(parts);
      this.shown.question = e.turn;
      return;
    }
    if (e.turnKind === "teach" || e.question === undefined) {
      const conceptId = e.concept ?? "";
      const label = state.concepts.find((c) => c.id === conceptId)?.label ?? conceptId;
      const parts: Content[] = [muted(`${label || state.topic} · teach`)];
      if (e.explain) parts.push(...proseParts(e.explain));
      if (e.explainPicture) parts.push(muted(""), { picture: e.explainPicture });
      const block = this.shell.printBlock(parts, true);
      this.block = { ...block, turn: e.turn, steps: 0 };
      this.shown.question = e.turn;
      return;
    }
    const block = printQuestion(
      this.shell,
      e.question,
      questionLabel(e, state),
      e.explain,
      e.explainPicture,
    );
    this.block = { ...block, turn: e.turn, steps: 0 };
    this.shown.question = e.turn;
    this.printSteps(e);
  }

  private printClarifications(e: Exchange): void {
    const list = e.clarifications ?? [];
    const seen = this.clarShown.get(e.turn) ?? 0;
    if (list.length <= seen) return;
    const fresh = list.slice(seen);
    for (let i = 0; i < fresh.length; i++) {
      const c = fresh[i];
      if (!c) continue;
      // Live clarify clears `turns.reply` after we already echoed it once; skip duplicating the
      // learner prompt and reset `shown.reply` so their actual answer later echoes cleanly.
      if (i === 0 && this.shown.reply === e.turn) {
        this.shown.reply = e.turn - 1;
        if (this.answeredTurn === e.turn) this.answeredTurn = undefined;
      } else {
        this.shell.echoLearnerMessage(c.question);
      }
      const parts: Content[] = [muted("Clarification · check stays open"), ...proseParts(c.answer)];
      if (c.picture) parts.push(muted(""), { picture: c.picture });
      this.shell.printBlock(parts, true, theme.warn);
    }
    this.clarShown.set(e.turn, list.length);
  }

  // The steps of the solution that the learner opened, below their question.
  private printSteps(e: Exchange): void {
    const seen = e.stepsSeen ?? 0;
    if (!e.question || this.block?.turn !== e.turn || seen <= this.block.steps) return;
    const gap = this.block.steps === 0 ? [muted("")] : [];
    this.block.add([...gap, ...stepParts(e.question, this.block.steps, seen)]);
    this.block.steps = seen;
  }

  // The steps that the learner did alone: after a right answer, or when they gave up. After a miss the
  // next question leads them on, so the steps stay closed.
  private printOtherSteps(e: Exchange): void {
    if (!e.question) return;
    const other = stepParts(e.question, e.stepsSeen ?? 0);
    if (other.length > 0) this.shell.printBlock(other);
  }

  private printAnswer(e: Exchange): void {
    const language = e.question?.code?.language;
    if (e.reply && e.turn > this.shown.reply) {
      this.block?.settle();
      this.shell.echoLearnerMessage(said(e.reply, language));
      if (e.reply.kind !== "code" && e.reply.draft !== undefined) {
        this.printUnsent(e.reply.draft, language);
      }
      if (e.reply.kind === "tellMe") this.printOtherSteps(e);
      this.shown.reply = e.turn;
    }
    if (e.verdict && e.turn > this.shown.verdict) {
      printVerdict(this.shell, e.verdict, e.misconception);
      if (e.reply?.kind === "code" && e.question) printTestRun(this.shell, e.question, e.reply.run);
      if (e.verdict === "correct") this.printOtherSteps(e);
      this.shown.verdict = e.turn;
    }
  }
}

// What a question is for: its place in the course, its Concept, and the Level it tests.
function questionLabel(e: Exchange, state: TrackState): string {
  const concept = e.question?.concept ?? e.concept ?? "";
  const label = state.concepts.find((c) => c.id === concept)?.label ?? concept;
  if (e.retestOf !== undefined) return `A question from earlier (re-test) · ${label}`;
  if (e.phase === "placement") return `Placement test · ${label}`;
  if (e.phase === "capstone") return `Capstone · ${label}`;
  if (e.phase === "final") return `Final test · ${label}`;
  const level = e.question?.targetLevel ?? 1;
  return `${label} · level ${level}: ${LEVEL_SKILL[level]}`;
}

// An open question as a transcript block: its label, the explanation and optional visual that lead
// to it, its picture, its read-only code snippet, its text, then its options lettered A–E, or the
// tests a code answer must pass.
export function printQuestion(
  shell: Shell,
  q: Question,
  label: string,
  explain?: string,
  explainPicture?: Picture,
): Block {
  const parts: Content[] = [muted(label)];
  if (explain) parts.push(...proseParts(explain), muted(""));
  if (explainPicture) parts.push({ picture: explainPicture }, muted(""));
  if (q.picture) parts.push({ picture: q.picture }, muted(""));
  if (q.snippet) parts.push({ snippet: q.snippet }, muted(""));
  parts.push(...proseParts(q.text, true));
  if (q.options) parts.push(muted(""));
  (q.options ?? []).forEach((_, i) => {
    parts.push(optionText(q, i));
  });
  if (q.code !== undefined) {
    parts.push(muted(""), muted("The app runs these tests on your code:"));
    parts.push({
      code: q.code.tests.map((test) => `  ${test}`).join("\n"),
      language: q.code.language,
    });
  }
  return shell.printBlock(parts, true);
}

// Render prose that may contain Markdown fenced code blocks into styled text and highlighted
// snippet blocks.
export function proseParts(text: string, strong = false): Content[] {
  return splitFencedCode(text).map((seg) =>
    seg.kind === "snippet" ? { snippet: seg.snippet } : prose(seg.text, strong),
  );
}

// Option `i` of a multiple-choice question, with its letter.
export function optionText(q: Question, i: number): StyledText {
  const letter = bold(fg(theme.accent)(`${OPTION_LETTERS[i]}  `));
  return new StyledText([letter, ...prose(q.options?.[i] ?? "").chunks]);
}

// Steps `from` to `to` of a question's solution, each with its number.
function stepParts(q: Question, from: number, to?: number): Content[] {
  const steps = q.steps ?? [];
  return steps
    .slice(from, to)
    .flatMap((step, i): Content[] => [
      new StyledText([
        fg(theme.muted)(`Step ${from + i + 1} of ${steps.length}  `),
        ...prose(step.text).chunks,
      ]),
      ...(step.picture ? [{ picture: step.picture }] : []),
    ]);
}

// The next step of an open question's solution that the learner can open, if there is one.
function stepToOpen(open: Exchange): number | undefined {
  const next = (open.stepsSeen ?? 0) + 1;
  return next <= (open.stepsAllowed ?? 0) ? next : undefined;
}

// The result of a code answer's tests: how many passed, and the tests it failed (or why the code did
// not run).
export function printTestRun(shell: Shell, q: Question, run: TestRun): void {
  if (run.error !== undefined) {
    shell.printLine(muted(`Your code did not run: ${run.error}`));
    return;
  }
  const passed = run.passed.filter(Boolean).length;
  shell.printLine(muted(`${passed} of ${run.passed.length} tests pass`));
  (q.code?.tests ?? []).forEach((test, i) => {
    if (run.passed[i] !== true) {
      const err = run.errors?.[i];
      shell.printLine(muted(err ? `✗ ${test}  — ${err}` : `✗ ${test}`));
    }
  });
}

function said(reply: Reply, language?: string): string | { code: string; language?: string } {
  if (reply.kind === "tellMe") return "just tell me";
  return reply.kind === "code" ? { code: reply.code, language } : reply.text;
}

// How far the loop has moved: turns, clarifications, then whether the last turn has reply & verdict.
function progressOf(state: TrackState): number {
  const last = state.exchanges.at(-1);
  const clars = last?.clarifications?.length ?? 0;
  return state.turns * 16 + clars * 4 + (last?.reply ? 2 : 0) + (last?.verdict ? 1 : 0);
}

// The lesson turn waiting for the learner's reply, if one is.
function openOf(state: TrackState): Exchange | undefined {
  if (state.posture === "answer" || state.owed || state.phase === "done") return undefined;
  const last = state.exchanges.at(-1);
  return last?.turnKind === "closing" ? undefined : last;
}

// The concept of the open turn, if one is open.
function currentOf(state: TrackState): string | undefined {
  const open = openOf(state);
  return open?.question?.concept ?? open?.concept;
}

function placeholderOf(state: TrackState): string {
  if (state.posture === "answer") return "Ask a question";
  if (state.phase === "done") return "The course is complete. Press tab, then q to quit";
  const open = openOf(state);
  if (!open) return "Thinking… type anytime to queue a follow-up or steer";
  if (open.turnKind === "teach" || open.question === undefined) {
    return "Ask a question, steer the lesson, or say 'next'";
  }
  if (open.question.kind === "code")
    return 'Write code above (ctrl-s), or ask any question here / "just tell me"';
  if (open.question.kind === "mcq") {
    const last = OPTION_LETTERS[(open.question.options?.length ?? 1) - 1];
    return `Type A–${last}, or ask any question anytime, or "just tell me"`;
  }
  const step = stepToOpen(open);
  if (step !== undefined)
    return `Answer, or press enter for step ${step} of ${open.question.steps?.length}`;
  if ((open.stepsSeen ?? 0) > 0) return 'You do the rest. Type your answer, or "just tell me"';
  return 'Type your answer, ask a question, or say "just tell me"';
}

function verdictMark(verdict: Verdict): TextChunk {
  switch (verdict) {
    case "correct":
      return fg(theme.correct)("✓");
    case "partial":
      return fg(theme.warn)("~");
    case "wrong":
      return fg(theme.wrong)("✗");
  }
}

export function printVerdict(shell: Shell, verdict: Verdict, misconception?: string): void {
  const head =
    verdict === "correct"
      ? fg(theme.correct)("Right")
      : verdict === "partial"
        ? fg(theme.warn)("Partly right")
        : fg(theme.wrong)("Not right");
  const why = misconception ? [fg(theme.muted)(`: ${misconception}`)] : [];
  shell.printLine(new StyledText([head, ...why]), { mark: verdictMark(verdict) });
}

export function printChange(shell: Shell, c: LevelChange): void {
  const up = Number.parseInt(c.to, 10) > Number.parseInt(c.from, 10);
  const down = Number.parseInt(c.to, 10) < Number.parseInt(c.from, 10);
  shell.printLine(muted(`${c.label}: level ${c.from} → ${c.to}`), {
    mark: up ? fg(theme.correct)("▲") : down ? fg(theme.warn)("▼") : fg(theme.muted)("·"),
  });
}

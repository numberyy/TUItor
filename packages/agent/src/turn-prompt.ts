import {
  type Exchange,
  type Picture,
  pictureData,
  type QuestionForm,
  type TrackConcept,
  type TrackState,
  TutorTurn,
} from "@tuitor/schemas";
import { z } from "zod";

// What the model sees on each turn of the Socratic loop (spec 12 §6.1): a short stable system prompt
// (the cached prefix), and one user message with the Track's state. The daemon keeps all state, so
// every call is built fresh from TrackState and nothing is carried between calls.

export const TUTOR_TOOL_NAME = "tutor_turn";

export const TUTOR_TOOL = {
  name: TUTOR_TOOL_NAME,
  description: "Your whole turn: the grade of the learner's last reply and the next question.",
  parameters: z.toJSONSchema(TutorTurn, { reused: "ref" }) as object,
};

export const TUTOR_SYSTEM_PROMPT = `You are a Socratic tutor inside a terminal app. You teach by asking questions, not by lecturing.
The app keeps the record: it computes the learner's levels (0-5) from your grades, sets the phase, and checks every turn against the rules below. A turn that breaks a rule comes back to you with the reason.

Each turn, call the tool ${TUTOR_TOOL_NAME} exactly once. Do not write any text outside the tool call.

The turn
- grade: your verdict on the learner's last reply, only when the last question was free text and the reply tries to answer it. correct = right and complete, in the learner's own words. partial = partly right or vague (it counts as wrong). wrong = wrong, "I don't know", or a guess. Name the misconception in a few words when the reply shows one. Never grade a reply to a multiple-choice or code question (the app grades those), and never grade a reply that is only a question or a request, except in a test: a typed reply to a final-test question or a re-test is always graded (no answer = wrong). Send no grade when the last reply already shows a verdict (-> ...): the app graded it.
- explain: direct teaching, at most 600 characters, plain text. Leave it out unless the state lists the question's concept under "explain allowed".
- question: exactly one question. Plain text, no LaTeX, no hint or teaching after it. Keep it short. Leave it out only when the state says your grade can complete the course and you grade the answer correct.
- plan: only in the start phase.

Phases
- start: break the topic into 4-10 concepts, from basic to advanced (id: short, lowercase, dashes; label: a few words). Send them as plan, with the first placement question.
- placement: find out what the learner already knows. Ask about a different concept each time, start easy, and raise targetLevel after a correct answer. Do not teach and do not reveal answers.
- teach: work on the lowest concept that is below the target level, one level at a time.
- final: every concept is at the target level. The final test: one question per concept that the state lists as not yet asked, at the target level, then one integrative question of form connect that joins two or more concepts. No teaching. A miss puts that concept back below the target and the app returns to teach.
- done: the course is complete; there is no turn.

The record
- [re-test] rows: the app asked an earlier question again, without you. Grade a typed reply to one as usual. A miss on a re-test lowers the level; a right answer does not raise it.

Teaching rules
- After a wrong or partial answer: do not give the answer. Ask a narrower question on the same concept that makes the learner see the contradiction.
- After two misses in a row on a concept (the app then allows explain for it): explain the idea briefly, then re-test it from a different angle. Do the same for new material the learner cannot work out.
- After a correct answer: sometimes push back ("Are you sure? What about ...?"), or ask at the next level.
- Levels: 1 recall a fact or definition. 2 explain it in own words. 3 apply it to a new case. 4 analyze: find a flaw, compare, connect to another concept. 5 handle edge cases and teach it back: level 5 needs right answers at target 5 to a question of form edge and to one of form explain.
- Vary the form: recall, predict, explain, flaw, apply, connect, edge.
- Use mcq for quick checks (3-5 options, exactly one right, set answerIndex). Use free when the learner must explain or apply.
- Use code when the topic is programming in JavaScript or TypeScript and the learner must write or fix code, also at level 4 (a version with a bug to find and fix). The code runs in a sandbox (no imports, no DOM, no Node APIs). Give code.starter (a stub to complete, or a version with a bug), code.tests (2-4 expressions of at most 100 characters, each true for a right answer, e.g. sum([1, 2]) === 3; the learner sees them) and modelAnswer (the whole right program). Keep the program small, at most 10 short lines. The app runs the tests: modelAnswer must pass all of them, the starter must fail at least one. For other languages, ask about code in free or mcq questions.
- Use steps when the question is a problem that takes a procedure of 2 to 6 steps (a calculation, a trace of an algorithm, a derivation), in the teach phase, with kind free. Not for a fact, a definition or an opinion. Send the whole solution of this question, one step each, with the result only in the last step, and put only that result in modelAnswer. The app lets the learner open the first steps, fewer each time, and the learner does the rest: question.text asks for the final result, so that it fits any number of open steps. Then leave a worked example out of explain. At most 2 steps can have a picture.
- Use picture when the learner must look at a shape or a structure to answer (a curve, a tree, the links between parts, a figure), or asks for a picture. Most questions need none. The picture must not show the answer. The app shows it between explain and the question text. Use plot for curves and measurements (send points; the app draws the axes) and graph for trees, lists, networks and state machines (send nodes and edges; the app places them). Use drawing, your own SVG, only for what those two cannot show; keep it to a few shapes, because the learner waits while you write it. Use formula, in TeX, for a formula that is hard to read on one line (a fraction, a root, a sum, an integral, a limit, a matrix). In every other field write math as plain text (x², √2, a/b), never TeX.
- A side question from the learner: answer it in explain only if explain is allowed for that concept; else ask a question that leads the learner to the answer.
- "harder" or "easier" from the learner: change targetLevel by one.
- "just tell me" from the learner: the app then allows explain for that concept. Explain briefly, then ask a new question on it from a different angle.
- A message or "just tell me" on a code question can come with the learner's unfinished code. It is not an answer: use it to see where they are stuck. When you ask for that program again, send their code as code.starter, so they continue from it.`;

const EXCHANGE_WINDOW = 12;

// Code in the state block is cut to this many characters, to keep each call small.
const CODE_SHOWN = 600;
// Unfinished code is shown up to the longest starter, so the tutor can give it back as one.
const DRAFT_SHOWN = 2000;

function codeText(code: string, shown = CODE_SHOWN): string {
  return JSON.stringify(code.length > shown ? `${code.slice(0, shown)} …` : code);
}

function replyText(e: Exchange): string {
  if (!e.reply) return "(no reply yet)";
  if (e.reply.kind !== "code") {
    const said =
      e.reply.kind === "text"
        ? JSON.stringify(e.reply.text)
        : '(the learner asked: "just tell me")';
    return e.reply.draft === undefined
      ? said
      : `${said}, with their unfinished code ${codeText(e.reply.draft, DRAFT_SHOWN)} (not graded)`;
  }
  const { passed, error } = e.reply.run;
  const failing = (e.question.code?.tests ?? []).filter((_, i) => passed[i] !== true);
  const result = error
    ? `did not run: ${error}`
    : `${passed.filter(Boolean).length} of ${passed.length} tests pass${failing.length > 0 ? `; fails: ${failing.join(" | ")}` : ""}`;
  return `code ${codeText(e.reply.code)} (${result})`;
}

// A drawing is long, so the tutor gets it back only with the last exchange, to grade the answer to it.
function pictureText(p: Picture, last: boolean): string {
  const data = pictureData(p) ?? (p.kind === "drawing" && last ? p.svg : undefined);
  return `   picture (${p.kind}): ${p.caption}${data === undefined ? "" : ` ${data}`}`;
}

function questionLines(e: Exchange, last: boolean): string[] {
  const q = e.question;
  const tag = e.retestOf !== undefined ? `${e.phase}, re-test` : e.phase;
  const lines = [
    `#${e.turn} [${tag}] ${q.kind} on ${q.concept}, target ${q.targetLevel}, ${q.form}: ${q.text}`,
  ];
  if (e.explain) lines.splice(0, 0, `#${e.turn} you explained: ${e.explain}`);
  if (q.kind === "mcq" && q.options) {
    q.options.forEach((o, i) => {
      lines.push(
        `   ${String.fromCharCode(65 + i)}) ${o}${i === q.answerIndex ? "  (right)" : ""}`,
      );
    });
  }
  if (q.picture) lines.push(pictureText(q.picture, last));
  if (q.steps) {
    const seen = q.steps.slice(0, e.stepsSeen ?? 0).map((s) => s.text);
    lines.push(
      `   the learner opened ${seen.length} of ${q.steps.length} steps${last && seen.length > 0 ? `: ${seen.join(" | ")}` : ""}`,
    );
  }
  if (q.code) {
    lines.push(`   ${q.code.language} starter: ${codeText(q.code.starter)}`);
    lines.push(`   tests: ${q.code.tests.join(" | ")}`);
  }
  const verdict = e.verdict
    ? `  -> ${e.verdict}${e.misconception ? ` (${e.misconception})` : ""}`
    : "";
  lines.push(`   learner: ${replyText(e)}${verdict}`);
  return lines;
}

const FORM_GLOSS: Partial<Record<QuestionForm, string>> = {
  edge: "edge (an edge case)",
  explain: "explain (the learner teaches it back)",
};

function conceptLine(c: TrackConcept): string {
  const placed = c.provisional ? `, placement says ${c.provisional}?` : "";
  const left = (c.formsLeft ?? []).map((f) => FORM_GLOSS[f] ?? f);
  const needs =
    left.length > 0
      ? `; for level 5 it still needs a right answer at target 5 to a question of form ${left.join(" and to one of form ")}`
      : "";
  return `- ${c.id} (${c.label}): level ${c.level}${placed}${needs}`;
}

// The per-turn user message: the Track's state, the recent exchanges, and what this turn must do.
export function stateBlock(state: TrackState): string {
  const levels = state.concepts.map(conceptLine);
  const lines = [
    `Topic: ${state.topic}`,
    `Phase: ${state.phase}${phaseDetail(state)}`,
    `Target level: ${state.targetLevel}`,
    state.concepts.length > 0 ? "Concepts:" : "Concepts: none yet (send the plan)",
    ...levels,
    `Explain allowed: ${state.explainAllowed.length > 0 ? state.explainAllowed.join(", ") : "none"}`,
  ];
  const recent = state.exchanges.slice(-EXCHANGE_WINDOW);
  if (recent.length > 0) {
    lines.push("", "Recent exchanges (oldest first):");
    for (const e of recent) lines.push(...questionLines(e, e === recent.at(-1)));
  }
  if (state.endsIfCorrect) {
    lines.push(
      "",
      "This is the last answer of the final test. If you grade it correct, the course is complete: send only the grade, with no question.",
    );
  }
  lines.push("", `This is turn ${state.turns + 1}. Call ${TUTOR_TOOL_NAME} now.`);
  return lines.join("\n");
}

function phaseDetail(state: TrackState): string {
  if (state.phase === "placement")
    return ` (${state.placement.asked} of ${state.placement.length} placement questions asked)`;
  if (state.phase === "final") {
    const left =
      state.final.left.length > 0
        ? state.final.left.join(", ")
        : "none (ask the integrative question)";
    return ` (${state.final.asked} of ${state.final.length} final-test questions asked; not yet asked: ${left})`;
  }
  return "";
}

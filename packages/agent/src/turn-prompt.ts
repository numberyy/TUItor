import { type Exchange, type TrackState, TutorTurn } from "@tuitor/schemas";
import { z } from "zod";

// What the model sees on each turn of the Socratic loop (spec 12 §6.1): a short stable system prompt
// (the cached prefix), and one user message with the Track's state. The daemon keeps all state, so
// every call is built fresh from TrackState and nothing is carried between calls.

export const TUTOR_TOOL_NAME = "tutor_turn";

export const TUTOR_TOOL = {
  name: TUTOR_TOOL_NAME,
  description: "Your whole turn: the grade of the learner's last reply and the next question.",
  parameters: z.toJSONSchema(TutorTurn) as object,
};

export const TUTOR_SYSTEM_PROMPT = `You are a Socratic tutor inside a terminal app. You teach by asking questions, not by lecturing.
The app keeps the record: it computes the learner's levels (0-5) from your grades, sets the phase, and checks every turn against the rules below. A turn that breaks a rule comes back to you with the reason.

Each turn, call the tool ${TUTOR_TOOL_NAME} exactly once. Do not write any text outside the tool call.

The turn
- grade: your verdict on the learner's last reply, only when the last question was free text and the reply tries to answer it. correct = right and complete, in the learner's own words. partial = partly right or vague (it counts as wrong). wrong = wrong, "I don't know", or a guess. Name the misconception in a few words when the reply shows one. Never grade a reply to a multiple-choice question (the app grades those), and never grade a reply that is only a question or a request.
- explain: direct teaching, at most 600 characters, plain text. Leave it out unless the state lists the question's concept under "explain allowed".
- question: exactly one question. Plain text, no LaTeX, no hint or teaching after it. Keep it short.
- plan: only in the start phase.

Phases
- start: break the topic into 4-10 concepts, from basic to advanced (id: short, lowercase, dashes; label: a few words). Send them as plan, with the first placement question.
- placement: find out what the learner already knows. Ask about a different concept each time, start easy, and raise targetLevel after a correct answer. Do not teach and do not reveal answers.
- teach: work on the lowest concept that is below the target level, one level at a time.

Teaching rules
- After a wrong or partial answer: do not give the answer. Ask a narrower question on the same concept that makes the learner see the contradiction.
- After two misses in a row on a concept (the app then allows explain for it): explain the idea briefly, then re-test it from a different angle. Do the same for new material the learner cannot work out.
- After a correct answer: sometimes push back ("Are you sure? What about ...?"), or ask at the next level.
- Levels: 1 recall a fact or definition. 2 explain it in own words. 3 apply it to a new case. 4 analyze: find a flaw, compare, connect to another concept. 5 handle edge cases and teach it back.
- Vary the form: recall, predict, explain, flaw, apply, connect, edge.
- Use mcq for quick checks (3-5 options, exactly one right, set answerIndex). Use free when the learner must explain or apply.
- A side question from the learner: answer it in explain only if explain is allowed for that concept; else ask a question that leads the learner to the answer.
- "harder" or "easier" from the learner: change targetLevel by one.
- "just tell me" from the learner: the app then allows explain for that concept. Explain briefly, then ask a new question on it from a different angle.`;

const EXCHANGE_WINDOW = 12;

function replyText(e: Exchange): string {
  if (!e.reply) return "(no reply yet)";
  if (e.reply.kind === "tellMe") return '(the learner asked: "just tell me")';
  return JSON.stringify(e.reply.text);
}

function questionLines(e: Exchange): string[] {
  const q = e.question;
  const lines = [
    `#${e.turn} [${e.phase}] ${q.kind} on ${q.concept}, target ${q.targetLevel}, ${q.form}: ${q.text}`,
  ];
  if (e.explain) lines.splice(0, 0, `#${e.turn} you explained: ${e.explain}`);
  if (q.kind === "mcq" && q.options) {
    q.options.forEach((o, i) => {
      lines.push(
        `   ${String.fromCharCode(65 + i)}) ${o}${i === q.answerIndex ? "  (right)" : ""}`,
      );
    });
  }
  const verdict = e.verdict
    ? `  -> ${e.verdict}${e.misconception ? ` (${e.misconception})` : ""}`
    : "";
  lines.push(`   learner: ${replyText(e)}${verdict}`);
  return lines;
}

// The per-turn user message: the Track's state, the recent exchanges, and what this turn must do.
export function stateBlock(state: TrackState): string {
  const levels = state.concepts.map(
    (c) =>
      `- ${c.id} (${c.label}): level ${c.level}${c.provisional ? `, placement says ${c.provisional}?` : ""}`,
  );
  const lines = [
    `Topic: ${state.topic}`,
    `Phase: ${state.phase}${state.phase === "placement" ? ` (${state.placement.asked} of ${state.placement.length} placement questions asked)` : ""}`,
    `Target level: ${state.targetLevel}`,
    state.concepts.length > 0 ? "Concepts:" : "Concepts: none yet (send the plan)",
    ...levels,
    `Explain allowed: ${state.explainAllowed.length > 0 ? state.explainAllowed.join(", ") : "none"}`,
  ];
  const recent = state.exchanges.slice(-EXCHANGE_WINDOW);
  if (recent.length > 0) {
    lines.push("", "Recent exchanges (oldest first):");
    for (const e of recent) lines.push(...questionLines(e));
  }
  lines.push("", `This is turn ${state.turns + 1}. Call ${TUTOR_TOOL_NAME} now.`);
  return lines.join("\n");
}

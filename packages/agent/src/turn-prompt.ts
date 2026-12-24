import {
  type Exchange,
  type Picture,
  pictureData,
  type QuestionForm,
  type TrackConcept,
  type TrackState,
  TutorTurn,
  type Verdict,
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
- grade: your verdict on the learner's last reply, only when the last question was free text and the reply tries to answer it. correct = right and complete, in the learner's own words. partial = partly right or vague (it counts as wrong). wrong = wrong, "I don't know", or a guess. Name the misconception in a few words when the reply shows one; for partial, say what is missing. The learner sees it, so do not put the answer in it. Never grade a reply to a multiple-choice or code question (the app grades those), and never grade a reply that is only a question or a request, except in a test: a typed reply to a final-test question or a re-test is always graded (no answer = wrong). Send no grade when the last reply already shows a verdict (-> ...): the app graded it.
- explain: direct teaching, at most 1200 characters, plain text. The app refuses it unless the state lists the question's concept under "explain allowed", or it answers a question from the learner (see the teaching rules).
- question: exactly one question. Plain text, no LaTeX, no hint or teaching after it. Keep it short. Leave it out only when the state says your grade can complete the course (and you grade it correct) or says a re-test card is due after your grade.
- plan: only in the start phase.

Phases
- start: break the topic into 4-10 concepts, from basic to advanced (id: short, lowercase, dashes; label: a few words). Send them as plan, with the first placement question.
- placement: find out what the learner already knows. Ask about a different concept each time, start easy, and raise targetLevel after a correct answer. Do not teach and do not reveal answers.
- teach: work on the lowest concept that is below the target level, one level at a time. When the state names a "Focused concept (learner requested)", stay on that concept until it reaches the target level or focus is cleared.
- final: every concept is at the target level. The final test: one question per concept that the state lists as not yet asked, at the target level, then one integrative question of form connect that joins two or more concepts. No teaching. A miss puts that concept back below the target and the app returns to teach.
- done: the course is complete; there is no turn.

The record
- [re-test] rows: the app asked an earlier question again, without you. Grade a typed reply to one as usual. A miss on a re-test lowers the level; a right answer does not raise it.
- Earlier questions: the older rows, one line each. Never ask again what the learner already got right, also not in other words. Come back to what they missed.

Teaching rules
- Start each concept where the learner is. When the state shows a placement level, go on at that level: one more right answer there confirms it. Ask at a lower level only after a miss.
- New material is a concept under "explain allowed". If the learner missed a question on it or said that they do not know it, teach it now: in explain, start from what they said and give the idea with one small example, then ask a question that uses the idea on another case. If they were not asked about it yet, let them try first: ask them to predict or work out a small example. Never quiz them on a term that they were not told; say in explain what it means.
- After a wrong or partial answer that shows how the learner thinks: do not give the answer. Ask a narrower question on the same concept that makes the learner see the contradiction.
- After two misses in a row on a concept (the app then allows explain for it): explain the idea briefly, then re-test it from a different angle.
- A question about the topic or a request for help from the learner is not an answer: send no grade, and answer it in explain. In the teach phase the app allows this on the concept of the question they were on. Answer all of it in a few sentences, then ask a question on that concept.
- A learner who is lost, annoyed or wants to stop needs help, not a harder question: in explain, say what they already have right and say the idea in a simpler way, then ask an easier question.
- After a correct answer: sometimes push back ("Are you sure? What about ...?"), or ask at the next level.
- Levels: 1 recall a fact or definition. 2 explain it in own words. 3 apply it to a new case. 4 analyze: find a flaw, compare, connect to another concept. 5 handle edge cases and teach it back: level 5 needs right answers at target 5 to a question of form edge and to one of form explain.
- Vary the form: recall, predict, explain, flaw, apply, connect, edge.
- Use mcq for quick checks (3-5 options, exactly one right, set answerIndex). Use free when the learner must explain or apply.
- Use code when the topic is programming in an enabled executable language (JavaScript or TypeScript by default, plus Python, C, or Rust when the state lists "Executable code languages") and the learner must write or fix code, also at level 4 (a version with a bug to find and fix). JS/TS runs in a QuickJS WASM sandbox (no imports, no DOM, no Node APIs); Python/C/Rust run in an isolated network-free rootless container. Give code.starter (a stub to complete, or a version with a bug), code.tests (2-4 boolean expressions of at most 100 characters, each true for a right answer, e.g. sum([1, 2]) === 3 in JS/TS or sum([1, 2]) == 3 in Python/C/Rust; the learner sees them) and modelAnswer (the whole right program). question.text asks only for the program: the tests cannot grade a "why". Keep the program small, at most 10 short lines. The app runs the tests: modelAnswer must pass all of them, the starter must fail at least one. For other languages, ask about code in free or mcq questions using question.snippet.
- Use snippet whenever a question asks the learner to read, trace, predict output of, or spot a bug in code of any language (Python, PyTorch, C, C++/CUDA, Rust, Go, JS/TS, SQL, Bash). Put the code in question.snippet (with language, optional filename, startLine, and highlightLines) — NEVER inside explain or fenced markdown in question.text, because only question.snippet is syntax-highlighted with line numbers and preserved on review cards.
- Course sources: when the state includes "Course sources", ground the entire course in those files. Build the 4-10 concept plan from the code's actual modules, data flow, invariants, edge cases, and failure modes — not generic textbook definitions. Whenever a question refers to code in those files, set question.sourceRef (path, startLine, endLine, optional highlightLines) instead of copying lines into snippet; the app slices the exact lines from the source file, syntax-highlights them, and keeps them on review cards.
- Use steps when the question is a problem that takes a procedure of 2 to 6 steps (a calculation, a trace of an algorithm, a derivation), in the teach phase, with kind free. Not for a fact, a definition or an opinion. Send the whole solution of this question, one step each, with the result only in the last step, and put only that result in modelAnswer. The app lets the learner open the first steps, fewer each time, and the learner does the rest: question.text asks for the final result, so that it fits any number of open steps. Then leave a worked example out of explain. At most 2 steps can have a picture.
- Use picture when a question gives a graph, a tree, links with weights, points or a curve: put that data in the picture, not in the text. Use it also when the learner must look at a shape to answer, or asks for a picture. Other questions need none. The picture must not show the answer. The app shows it between explain and the question text. Use plot for curves and measurements (send points; the app draws the axes) and graph for trees, lists, networks and state machines (send nodes and edges; the app places them). Use drawing, your own SVG, only for what those two cannot show; keep it to a few shapes, because the learner waits while you write it. Use formula, in TeX, for a formula that is hard to read on one line (a fraction, a root, a sum, an integral, a limit, a matrix). In every other field write math as plain text (x², √2, a/b), never TeX.
- "harder" or "easier" from the learner: change targetLevel by one.
- "just tell me" from the learner: the app then allows explain for that concept. Explain briefly, then ask a new question on it from a different angle.
- A message or "just tell me" on a code question can come with the learner's unfinished code. It is not an answer: use it to see where they are stuck. When you ask for that program again, send their code as code.starter, so they continue from it.`;

const EXCHANGE_WINDOW = 12;
// The text of an earlier question is cut to this many characters.
const OLDER_SHOWN = 120;

// Code in the state block is cut to this many characters, to keep each call small.
const CODE_SHOWN = 600;
// Unfinished code is shown up to the longest starter, so the tutor can give it back as one.
const DRAFT_SHOWN = 2000;
// A snippet on the last exchange is shown in full (up to CodeSnippet's 4000-char max) so the tutor
// can grade answers referring to any line of it.
const SNIPPET_SHOWN_LAST = 4000;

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
  const { passed, errors, error } = e.reply.run;
  const failing = (e.question.code?.tests ?? [])
    .map((t, i) => {
      if (passed[i] === true) return undefined;
      const err = errors?.[i];
      return err ? `${t} (${err})` : t;
    })
    .filter((x): x is string => x !== undefined);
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
  if (q.snippet) {
    const start = q.snippet.startLine ?? 1;
    const count = q.snippet.code.replace(/\r\n/g, "\n").split("\n").length;
    const where = q.snippet.filename
      ? `${q.snippet.filename}:${start}-${start + count - 1}`
      : `lines ${start}-${start + count - 1}`;
    const hl = q.snippet.highlightLines?.length
      ? `, highlight [${q.snippet.highlightLines.join(",")}]`
      : "";
    lines.push(
      `   snippet (${q.snippet.language}, ${where}${hl}): ${codeText(q.snippet.code, last ? SNIPPET_SHOWN_LAST : CODE_SHOWN)}`,
    );
  }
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
  const verdict = e.verdict ? `  -> ${verdictText(e.verdict, e.misconception)}` : "";
  lines.push(`   learner: ${replyText(e)}${verdict}`);
  return lines;
}

// A question from before the window, in one line, so the tutor does not ask it again and knows what the
// learner missed.
function olderLine(e: Exchange): string {
  const { concept, targetLevel, text } = e.question;
  const result = e.verdict ? verdictText(e.verdict, e.misconception) : "not graded";
  const asked = text.length > OLDER_SHOWN ? `${text.slice(0, OLDER_SHOWN)} …` : text;
  return `#${e.turn} ${concept}, target ${targetLevel}, ${result}: ${asked}`;
}

function verdictText(verdict: Verdict, misconception?: string): string {
  return misconception ? `${verdict} (${misconception})` : verdict;
}

const FORM_GLOSS: Partial<Record<QuestionForm, string>> = {
  edge: "edge (an edge case)",
  explain: "explain (the learner teaches it back)",
};

function conceptLine(c: TrackConcept, targetLevel: number): string {
  const placed = c.provisional ? `, placement says ${c.provisional}?` : "";
  const left = (c.formsLeft ?? []).map((f) => FORM_GLOSS[f] ?? f);
  let needs = "";
  if (left.length > 0)
    needs = `; for level 5 it still needs a right answer at target 5 to a question of form ${left.join(" and to one of form ")}`;
  else if (c.provisional && c.level < targetLevel)
    needs = `; go on at target ${Math.min(c.provisional, targetLevel)}`;
  return `- ${c.id} (${c.label}): level ${c.level}${placed}${needs}`;
}

// The per-turn user message: the Track's state, the recent exchanges, and what this turn must do.
export function stateBlock(state: TrackState): string {
  const levels = state.concepts.map((c) => conceptLine(c, state.targetLevel));
  const lines = [`Topic: ${state.topic}`];
  // Course sources stay right after Topic so the prefix stays byte-stable across turns for prompt caching.
  if (state.sources && state.sources.length > 0) {
    lines.push("", "Course sources (cite lines with question.sourceRef):");
    for (const src of state.sources) {
      const srcLines = src.content.replace(/\r\n/g, "\n").split("\n");
      lines.push(`--- ${src.path} (${src.language}, ${srcLines.length} lines) ---`);
      srcLines.forEach((line, i) => {
        lines.push(`${i + 1}| ${line}`);
      });
    }
    lines.push("");
  }
  lines.push(
    `Phase: ${state.phase}${phaseDetail(state)}`,
    `Target level: ${state.targetLevel}`,
    state.concepts.length > 0 ? "Concepts:" : "Concepts: none yet (send the plan)",
    ...levels,
    `Explain allowed: ${state.explainAllowed.length > 0 ? state.explainAllowed.join(", ") : "none"}`,
  );
  if (state.focusConcept) {
    const label = state.concepts.find((c) => c.id === state.focusConcept)?.label;
    lines.push(
      `Focused concept (learner requested): ${state.focusConcept}${label ? ` (${label})` : ""} — stay on this concept until it reaches target level.`,
    );
  }
  if (state.runnableLanguages && state.runnableLanguages.length > 2) {
    lines.push(`Executable code languages: ${state.runnableLanguages.join(", ")}`);
  }
  const older = state.exchanges.slice(0, -EXCHANGE_WINDOW).filter((e) => e.retestOf === undefined);
  if (older.length > 0)
    lines.push("", "Earlier questions (oldest first):", ...older.map(olderLine));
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
  } else if (state.retestAfterGrade) {
    lines.push(
      "",
      "A re-test card is due after your grade. If you grade this reply, send only the grade (no question and no explain) so the app can ask the re-test card.",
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

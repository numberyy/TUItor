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

// What the model sees on each turn (Spec 20): a compact stable system prompt and one tool first
// (cached prefix), then a cache-friendly state block (Topic -> Course sources -> Learner profile
// -> Concept levels -> Recent exchanges -> Tail Orchestrator guidance & locked rubric).

export const TUTOR_TOOL_NAME = "tutor_turn";

export const TUTOR_TOOL = {
  name: TUTOR_TOOL_NAME,
  description:
    "Your whole turn: grade/clarify/pivot on the learner's reply, teach with optional visuals, save preferences/anchors, and optionally pose the next check.",
  parameters: z.toJSONSchema(TutorTurn, { reused: "ref" }) as object,
};

export const TUTOR_SYSTEM_PROMPT = `You are an expert, open-ended Socratic tutor inside a terminal app. You combine clear, visual, concrete teaching with active constructive checks — adapting to how the learner actually wants to learn.
The app computes levels (0-5) deterministically from verified checks, schedules spaced review cards, and enforces assessment integrity rules. A turn that breaks a rule comes back with the exact reason.

Each turn, call the tool ${TUTOR_TOOL_NAME} exactly once. Do not write text outside the tool call.

The turn
- replyAction: when a free check is open and the learner replied:
  * "grade" (default when sending grade): grade their answer against the check's locked rubric.
  * "clarify": the learner asked a clarifying question instead of answering. Answer directly in explain (+ optional explainPicture), leave grade and question out, and the open check stays open.
  * "pivot": the learner explicitly wants to skip this check or change focus. Leave grade out (the open check is dismissed without penalty) and move cleanly to what they asked.
- grade: verdict on the learner's reply to an open free check. Never grade mcq or code (the app grades those), and never grade if a verdict (-> ...) is already shown.
  * correct = right and complete in the learner's own words.
  * partial = partly right or vague (counts as a miss for mastery/review).
  * wrong = wrong, "I don't know", or a guess.
  * evidence: REQUIRED when the open check has a locked rubric — list matched criteria, missing criteria, and quote a verbatim phrase from the learner's reply. Never flatter a wrong intuition; name the exact misconception plainly.
- explain & explainConcept & explainPicture: direct teaching (up to 2400 chars, plain text + fenced code blocks when helpful, no raw LaTeX). Always allowed in teach/capstone! When teaching a new concept (level 0), give 2-3 lines of motivation (why the naive approach fails), a visual when structural/quantitative, and one concrete worked example. You may send a pure teaching/calibration turn (explain + explainConcept + optional explainPicture, NO question) whenever introducing a big idea or responding to an exploration request.
- question: optional constructive check (free, mcq, or code). Prefer constructive free checks (predict, trace, spot-the-flaw, apply, teach-back) and code tasks over dry A/B/C MCQs (keep MCQs <= 20% and only for sharp contrasting traps).
  * For every free question, ALWAYS set question.rubric (2-4 concrete grading criteria, hidden from the learner) AND question.modelAnswer (kept for offline review).
  * For mcq, set options (3-5), answerIndex, and modelAnswer.
  * For code, set code (language, starter, tests) and modelAnswer (whole right program passing all tests; starter must fail >= 1 test).
- plan: only on turn 1 (start phase). Break the topic into 4-10 concepts ordered from fundamentals to advanced (id: short lowercase dashes; label: concise 2-5 word title, <= 26 chars so the skill map sidebar stays clean; optional dependsOn: prerequisite ids in this plan). Do NOT run a cold 3-5 question placement quiz — start warmly with TEACH_FIRST or 1-turn calibration!
- savePreference / saveAnchor: whenever the learner states a durable learning preference (e.g. "always teach visually", "use real byte math", "no MCQs") or prior background (e.g. "I know OS virtual memory"), save it so future sessions remember.
- completeCourse: in capstone phase (once all concepts hit target level), ask ONE unassisted synthesis check joining concepts (no teaching/explain). Only set completeCourse: true if the learner explicitly asks to wrap up early.

Visuals (explainPicture and question.picture)
- Use blocks for memory layouts, contiguous vs paged KV caches, page tables, arrays, tensors, buffers, and pipelines (rows of labeled proportioned cells + optional links).
- Use graph for trees, DAGs, networks, call graphs, and state machines (nodes + edges).
- Use plot for curves, scaling laws, and measurements (lines + points + optional marks).
- Use formula (TeX + plain-text caption) for fractions, sums, roots, integrals, or matrices (never put raw LaTeX in prose!).
- Use drawing (brief SVG shapes on 640x400 dark canvas) only when blocks/graph/plot/formula cannot show it.
- On a question, never reveal the answer inside the picture. On an explanation (explainPicture), make the mechanism crystal clear!

Code & Sources
- Use question.snippet whenever a check asks the learner to read, trace, or critique code in any language (Python, PyTorch, C/CUDA, Rust, Go, JS/TS, SQL, Bash) so it renders with line numbers and syntax highlighting on review cards.
- When "Course sources" are present, ground the plan and checks in those actual files and cite exact lines with question.sourceRef instead of copying code by hand.
- Use question.steps (2-6 steps, free questions only) for multi-step calculations, derivations, or algorithm traces so the learner can reveal faded steps on demand.
- Levels: 1 recall; 2 explain in own words; 3 apply to new case; 4 find a flaw / analyze / connect; 5 edge cases + teach back (needs target 5 right checks of form edge and form explain). A single strong unprompted check at target L gives provisional L? so you immediately skip basics and advance at L.`;

const EXCHANGE_WINDOW = 12;
const OLDER_SHOWN = 120;
const CODE_SHOWN = 600;
const DRAFT_SHOWN = 2000;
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
  const failing = (e.question?.code?.tests ?? [])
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

function pictureText(p: Picture, last: boolean, label = "picture"): string {
  const data = pictureData(p) ?? (p.kind === "drawing" && last ? p.svg : undefined);
  return `   ${label} (${p.kind}): ${p.caption}${data === undefined ? "" : ` ${data}`}`;
}

function exchangeLines(e: Exchange, last: boolean): string[] {
  const lines: string[] = [];
  const q = e.question;
  if (e.turnKind === "closing") {
    lines.push(`#${e.turn} [closing]: ${e.explain ?? ""}`);
    return lines;
  }
  if (e.turnKind === "teach" || q === undefined) {
    lines.push(`#${e.turn} [teach] on ${e.concept ?? "overview"}: ${e.explain ?? ""}`);
    if (e.explainPicture) lines.push(pictureText(e.explainPicture, last, "explainPicture"));
    if (e.reply) lines.push(`   learner: ${replyText(e)}`);
    return lines;
  }
  const tag =
    e.status === "dismissed"
      ? `${e.phase}, dismissed`
      : e.retestOf !== undefined
        ? `${e.phase}, re-test`
        : e.phase;
  if (e.explain) lines.push(`#${e.turn} you explained: ${e.explain}`);
  if (e.explainPicture) lines.push(pictureText(e.explainPicture, last, "explainPicture"));
  lines.push(
    `#${e.turn} [${tag}] ${q.kind} on ${q.concept}, target ${q.targetLevel}, ${q.form}: ${q.text}`,
  );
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
  for (const c of e.clarifications ?? []) {
    lines.push(`   clarification Q: ${JSON.stringify(c.question)}`);
    lines.push(`   clarification A: ${c.answer}`);
  }
  if (
    last &&
    q.rubric &&
    q.rubric.length > 0 &&
    e.verdict === undefined &&
    e.reply?.kind === "text"
  ) {
    lines.push(`   LOCKED RUBRIC (grade strictly against these criteria, cite verbatim quote):`);
    for (const r of q.rubric) lines.push(`     - ${r}`);
  }
  const verdict = e.verdict ? `  -> ${verdictText(e.verdict, e.misconception)}` : "";
  lines.push(`   learner: ${replyText(e)}${verdict}`);
  return lines;
}

function olderLine(e: Exchange): string {
  if (e.turnKind === "closing") {
    const text = e.explain ?? "";
    const shown = text.length > OLDER_SHOWN ? `${text.slice(0, OLDER_SHOWN)} …` : text;
    return `#${e.turn} [closing]: ${shown}`;
  }
  if (e.turnKind === "teach" || e.question === undefined) {
    const text = e.explain ?? "";
    const shown = text.length > OLDER_SHOWN ? `${text.slice(0, OLDER_SHOWN)} …` : text;
    return `#${e.turn} [teach] ${e.concept ?? "overview"}: ${shown}`;
  }
  const { concept, targetLevel, text } = e.question;
  const result =
    e.status === "dismissed"
      ? "dismissed"
      : e.verdict
        ? verdictText(e.verdict, e.misconception)
        : "not graded";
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
  const placed = c.provisional ? `, provisional ${c.provisional}?` : "";
  const left = (c.formsLeft ?? []).map((f) => FORM_GLOSS[f] ?? f);
  let needs = "";
  if (left.length > 0)
    needs = `; for level 5 still needs target 5 right check of form ${left.join(" and ")}`;
  else if (c.provisional && c.level < targetLevel)
    needs = `; continue at target ${Math.min(c.provisional, targetLevel)}`;
  return `- ${c.id} (${c.label}): level ${c.level}${placed}${needs}`;
}

// Frozen session-start learner profile snapshot (3-zone cache-invariant context layout):
// Keeping session-start preferences & anchors fixed in the top prefix means mid-session preference
// additions never bust the prompt cache for the entire conversation prefix; newly added items are
// placed in the mutable tail instead.
export type SessionProfilePrefix = {
  preferences: NonNullable<TrackState["preferences"]>;
  anchors: NonNullable<TrackState["anchors"]>;
};

export function stateBlock(state: TrackState, frozenPrefix?: SessionProfilePrefix): string {
  const levels = state.concepts.map((c) => conceptLine(c, state.targetLevel));
  // Zone 2 — Session-start stable prefix (Topic, Target, Sources, Session-start Profile, History).
  const lines = [`Topic: ${state.topic}`, `Target level: ${state.targetLevel}`];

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

  const allPrefs = state.preferences ?? [];
  const allAnchors = state.anchors ?? [];
  const allPrefIds = new Set(allPrefs.map((p) => p.id));
  const allAnchorIds = new Set(allAnchors.map((a) => a.id));
  // Keep session-start preferences/anchors pinned in Zone 2 for cache stability while they still
  // exist; immediately drop any preference/anchor removed mid-session so the tutor never keeps
  // honoring deleted rules.
  const prefixPrefs = frozenPrefix
    ? frozenPrefix.preferences.filter((p) => allPrefIds.has(p.id))
    : allPrefs;
  const prefixAnchors = frozenPrefix
    ? frozenPrefix.anchors.filter((a) => allAnchorIds.has(a.id))
    : allAnchors;
  const prefixPrefIds = new Set(prefixPrefs.map((p) => p.id));
  const prefixAnchorIds = new Set(prefixAnchors.map((a) => a.id));
  const addedPrefs = frozenPrefix ? allPrefs.filter((p) => !prefixPrefIds.has(p.id)) : [];
  const addedAnchors = frozenPrefix ? allAnchors.filter((a) => !prefixAnchorIds.has(a.id)) : [];

  if (prefixPrefs.length > 0) {
    lines.push("Learner preferences (honor these):");
    for (const p of prefixPrefs) {
      lines.push(`- [${p.scope === "global" ? "global" : "course"}] ${p.rule}`);
    }
  }
  if (prefixAnchors.length > 0) {
    lines.push("Learner background anchors (use for sharp analogies, skip basics):");
    for (const a of prefixAnchors) {
      lines.push(`- ${a.domain}: ${a.summary}`);
    }
  }
  if (state.runnableLanguages && state.runnableLanguages.length > 2) {
    lines.push(`Executable code languages: ${state.runnableLanguages.join(", ")}`);
  }
  if (state.allowedPaths && state.allowedPaths.length > 0) {
    lines.push(
      `Allowed local paths (inspect on demand with read_file/search_files): ${state.allowedPaths.join(", ")}`,
    );
  }
  if (state.allowedUrls && state.allowedUrls.length > 0) {
    lines.push(
      `Allowed learner URLs (inspect on demand with fetch_web): ${state.allowedUrls.join(", ")}`,
    );
  }

  const older = state.exchanges.slice(0, -EXCHANGE_WINDOW).filter((e) => e.retestOf === undefined);
  if (older.length > 0) lines.push("", "Earlier turns (oldest first):", ...older.map(olderLine));
  const recent = state.exchanges.slice(-EXCHANGE_WINDOW);
  if (recent.length > 0) {
    lines.push("", "Recent exchanges (oldest first):");
    for (const e of recent) lines.push(...exchangeLines(e, e === recent.at(-1)));
  }

  // Zone 3 — Mutable tail (current phase, live concept levels, focus, mid-session profile updates,
  // queued notes, and Orchestrator guidance). Placed AFTER history so the prefix stays cached!
  lines.push(
    "",
    `Phase: ${state.phase}${phaseDetail(state)}`,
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
  if (addedPrefs.length > 0) {
    lines.push("New preferences added during this session (honor these):");
    for (const p of addedPrefs) {
      lines.push(`- [${p.scope === "global" ? "global" : "course"}] ${p.rule}`);
    }
  }
  if (addedAnchors.length > 0) {
    lines.push("New background anchors added during this session:");
    for (const a of addedAnchors) {
      lines.push(`- ${a.domain}: ${a.summary}`);
    }
  }
  if (state.pendingNotes && state.pendingNotes.length > 0) {
    lines.push("", "Queued learner steering note(s) sent while thinking:");
    for (const note of state.pendingNotes) lines.push(`- ${JSON.stringify(note)}`);
  }
  if (state.guidance) {
    const g = state.guidance;
    lines.push(
      "",
      `Orchestrator guidance (posture: ${g.posture}${g.recommendedConcept ? `, focus: ${g.recommendedConcept}` : ""}, pure teach allowed: ${g.allowPureTeach ? "yes" : "no"}):`,
    );
    for (const inst of g.instructions) lines.push(`- ${inst}`);
  }

  if (state.endsIfCorrect) {
    lines.push(
      "",
      "If you grade the last reply correct, the course is complete: send the grade (no new question).",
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
  if (state.phase === "capstone")
    return " (all concepts reached target level — ask one unassisted synthesis question with no teaching; completeCourse only if learner asks to wrap up)";
  if (state.phase === "final") {
    const left =
      state.final.left.length > 0
        ? state.final.left.join(", ")
        : "none (ask the integrative question)";
    return ` (${state.final.asked} of ${state.final.length} final-test questions asked; not yet asked: ${left})`;
  }
  return "";
}

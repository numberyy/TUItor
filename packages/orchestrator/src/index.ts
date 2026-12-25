import type {
  ConceptKey,
  PlanEntry,
  Preference,
  ProfileAnchor,
  TrackConcept,
  TurnGuidance,
  Verdict,
} from "@tuitor/schemas";

// Pure pedagogical orchestration policy (Spec 20 Part 3).
// Zero I/O, zero SQLite, zero LLM calls, zero UI imports. Given the learner's profile,
// current concept levels, prerequisite edges, and recent turn history, outputs compact
// TurnGuidance steering the tutor's next turn.

export type RecentCheck = {
  concept: ConceptKey;
  targetLevel: number;
  verdict?: Verdict;
  explained: boolean;
  isPureTeach: boolean;
};

export type OrchestratorInput = {
  phase: "start" | "placement" | "teach" | "capstone" | "final" | "done";
  targetLevel: number;
  plan: PlanEntry[];
  concepts: TrackConcept[];
  focusConcept?: ConceptKey;
  recent: RecentCheck[];
  preferences: Preference[];
  anchors: ProfileAnchor[];
  pendingNotes: string[];
  hasOpenCheck: boolean;
  retestDue: boolean;
};

const VISUAL_PREF = /\b(visual|diagram|draw|picture|chart|graph|block|show me)\b/i;

export function planTurnGuidance(input: OrchestratorInput): TurnGuidance {
  const {
    phase,
    targetLevel,
    plan,
    concepts,
    focusConcept,
    recent,
    preferences,
    anchors,
    pendingNotes,
    hasOpenCheck,
    retestDue,
  } = input;

  const wantsVisual =
    preferences.some((p) => VISUAL_PREF.test(p.rule)) ||
    pendingNotes.some((n) => VISUAL_PREF.test(n));

  if (phase === "start" || concepts.length === 0) {
    const instructions = [
      "Propose a 4-10 concept roadmap ordered from fundamentals to advanced (with dependsOn where helpful).",
      "Do NOT force a 3-5 question cold quiz. Start with a concise warm TEACH_FIRST overview or 1-turn calibration of the first concept, with a concrete visual when helpful.",
      "You may send a pure teaching/calibration turn (explain + optional explainPicture, no forced question) OR pair a brief explanation with one grounded check.",
    ];
    if (anchors.length > 0) {
      instructions.push(
        "Use the learner's background anchors to pick sharp analogies and skip basics they already know.",
      );
    }
    return {
      posture: "calibrate",
      allowPureTeach: true,
      suggestVisual: true,
      instructions,
    };
  }

  if (phase === "capstone" || phase === "final") {
    return {
      posture: "capstone",
      allowPureTeach: false,
      suggestVisual: wantsVisual,
      instructions:
        phase === "capstone"
          ? [
              "All concepts reached target level. Ask ONE unassisted synthesis capstone question joining concepts (no teaching/explain). Only set completeCourse: true if the learner explicitly asks to wrap up early.",
            ]
          : [
              "Final test: check remaining concepts at the target level, then one integrative connect check, with no teaching.",
            ],
    };
  }

  // Pick the active concept to focus on: learner focus > prerequisite repair > lowest unfinished concept.
  const levelOf = new Map(concepts.map((c) => [c.id, c.provisional ?? c.level]));
  const labelOf = new Map(plan.map((p) => [p.id, p.label]));

  // Prerequisite diagnosis: if the most recent graded check was wrong/partial on concept B,
  // check B's direct dependsOn prerequisites for a shaky prerequisite A.
  let prerequisiteRepair: TurnGuidance["prerequisiteRepair"];
  const lastGraded = recent.findLast((r) => !r.isPureTeach && r.verdict !== undefined);
  if (lastGraded && lastGraded.verdict !== "correct") {
    const entry = plan.find((p) => p.id === lastGraded.concept);
    for (const prereq of entry?.dependsOn ?? []) {
      const prereqLevel = levelOf.get(prereq) ?? 0;
      const needed = Math.min(targetLevel, Math.max(1, lastGraded.targetLevel - 1));
      if (prereqLevel < needed) {
        prerequisiteRepair = {
          concept: prereq,
          label: labelOf.get(prereq) ?? prereq,
          reason: `Missed "${labelOf.get(lastGraded.concept) ?? lastGraded.concept}" while prerequisite "${labelOf.get(prereq) ?? prereq}" is at level ${prereqLevel}.`,
        };
        break;
      }
    }
  }

  const focused =
    focusConcept && (levelOf.get(focusConcept) ?? 0) < targetLevel ? focusConcept : undefined;
  const lowest = concepts
    .filter((c) => c.level < targetLevel)
    .sort((a, b) => (a.provisional ?? a.level) - (b.provisional ?? b.level))[0]?.id;
  const recommendedConcept = focused ?? prerequisiteRepair?.concept ?? lowest ?? concepts[0]?.id;

  const effectiveLevel = recommendedConcept ? (levelOf.get(recommendedConcept) ?? 0) : 0;
  const alreadyExplained =
    recommendedConcept !== undefined &&
    recent.some((r) => r.concept === recommendedConcept && (r.explained || r.isPureTeach));

  // Expertise-Reversal posture (Sweller / Kalyuga):
  // L0 -> teach_first; L1-2 -> scaffolded; L3-4 -> challenge; L5 -> teach_back.
  let posture: TurnGuidance["posture"];
  if (effectiveLevel === 0) posture = "teach_first";
  else if (effectiveLevel <= 2) posture = "scaffolded";
  else if (effectiveLevel <= 4) posture = "challenge";
  else posture = "teach_back";

  const instructions: string[] = [];

  if (pendingNotes.length > 0) {
    instructions.push(
      `Address the learner's queued steering note(s) first: ${pendingNotes.map((n) => JSON.stringify(n)).join("; ")}.`,
    );
  }

  if (hasOpenCheck) {
    instructions.push(
      "If the learner answered the open check, grade it against its locked rubric with quoted evidence. If they asked a clarifying question instead, set replyAction: 'clarify' and answer directly in explain without closing the check. If they asked to skip/pivot, set replyAction: 'pivot'.",
    );
  }

  if (prerequisiteRepair) {
    instructions.push(
      `Prerequisite repair: ${prerequisiteRepair.reason} Briefly shore up "${prerequisiteRepair.label}" before retrying.`,
    );
  }

  switch (posture) {
    case "teach_first":
      instructions.push(
        alreadyExplained
          ? "Concept is at level 0: reinforce with a fresh concrete example or visual, then check understanding constructively."
          : "New concept (level 0): TEACH FIRST — give 2-3 lines of motivation (why naive fails), a visual when structural/quantitative, and one concrete worked example before testing.",
      );
      break;
    case "scaffolded":
      instructions.push(
        "Developing (level 1-2): prefer predict-before-reveal, concrete traces, or faded steps over dry recall MCQs.",
      );
      break;
    case "challenge":
      instructions.push(
        "Proficient (level 3-4): challenge with spot-the-flaw, contrasting edge cases, code/applied problems, or cross-concept connections.",
      );
      break;
    case "teach_back":
      instructions.push(
        "Mastery (level 5): ask the learner to teach the mechanism back in their own words and handle an adversarial edge case.",
      );
      break;
  }

  if (wantsVisual) {
    instructions.push(
      "Learner prefers visuals: include explainPicture or question.picture (blocks, graph, plot, formula, or drawing) whenever structure, memory, flow, or math is involved.",
    );
  }

  const allowPureTeach = !retestDue && phase === "teach";
  const suggestVisual = wantsVisual || (posture === "teach_first" && !alreadyExplained);

  return {
    posture,
    ...(recommendedConcept ? { recommendedConcept } : {}),
    ...(prerequisiteRepair ? { prerequisiteRepair } : {}),
    allowPureTeach,
    suggestVisual,
    instructions,
  };
}

// Normalize text for deterministic quoted-evidence verification: lowercase, strip punctuation,
// collapse whitespace.
function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const NEGATION_WORDS = new Set([
  "not",
  "no",
  "never",
  "none",
  "cannot",
  "cant",
  "dont",
  "doesnt",
  "didnt",
  "wont",
  "isnt",
  "arent",
  "wasnt",
  "werent",
  "without",
]);

function collapseSpaces(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function hasNegation(text: string): boolean {
  for (const w of normalizeText(text).split(" ")) {
    if (NEGATION_WORDS.has(w)) return true;
  }
  return false;
}

// Verify in code that `grade.evidence.quote` actually appears verbatim in the learner's reply
// (anti-hallucination / anti-sycophancy check):
// 1. Exact case-insensitive whitespace-collapsed substring (handles symbol-only answers like `<` or `!=`).
// 2. Exact normalized contiguous substring (tolerates punctuation/casing differences while strictly
//    rejecting inserted/omitted words such as polarity-flipping "not").
// 3. Ellipsis (`...` / `…`) segments matched strictly in order, forbidding skipped negation words.
export function verifyQuotedEvidence(replyText: string, quote: string): boolean {
  const rawReply = collapseSpaces(replyText);
  const rawQuote = collapseSpaces(quote);
  if (rawQuote.length === 0 || rawReply.length === 0) return false;
  if (rawReply.includes(rawQuote)) return true;

  const normReply = normalizeText(replyText);
  const normQuote = normalizeText(quote);
  if (normQuote.length === 0 || normReply.length === 0) return false;
  if (normReply.includes(normQuote)) return true;

  if (quote.includes("...") || quote.includes("…")) {
    const parts = quote
      .split(/\.{3,}|…/)
      .map(normalizeText)
      .filter((p) => p.length > 0);
    if (parts.length < 2) return false;
    let cursor = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? "";
      const found = normReply.indexOf(part, cursor);
      if (found < 0) return false;
      if (i > 0) {
        const skipped = normReply.slice(cursor, found);
        if (hasNegation(skipped)) return false;
      }
      cursor = found + part.length;
    }
    return true;
  }

  return false;
}

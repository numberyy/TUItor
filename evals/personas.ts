import type { Script } from "@tuitor/agent";

// Personas (v0.2 eval harness): a persona is a DETERMINISTIC learner-behavior script paired with the
// tutor-side moves it provokes. In the CI (zero-token) layer both sides are scripted — the persona's
// learner events drive the in-process Dispatch and the tutor's scripted AgentPort answers each wake,
// in lockstep — so a "full lesson" runs with no model and no socket. In the LLM-as-learner layer
// (run.ts) the SAME persona prompt drives a real model as the LEARNER; the tutor side is the scripted
// (or live) tutor. The persona is the shared spec across both layers.
//
// The tutor moves are the prompt-variant stand-in for the CI layer: a real pedagogy prompt produces
// tutor behavior; in CI we encode that behavior as a deterministic Script keyed by variant, so the
// A/B mechanism (the harness accepts a variant) is exercised with zero tokens. The LLM layer swaps a
// real system prompt in. The scripted tutor advances one step per wake (ScriptedAgent), so a
// persona's tutor Script has exactly one step per wake the persona's events produce, in order.

export type LearnerEvent =
  | { kind: "message"; text: string }
  | { kind: "quiz_answered"; item: string; correct: boolean };

// A prompt-variant id: in the CI layer it selects the tutor Script; in the LLM layer it selects the
// real system prompt. "control" is the shipped predict-then-reveal posture; "eager" is a hypothetical
// variant that reaches for reveal more readily — a worse posture the metrics should expose (it
// produces more Refusals, since the Registrar still gates every reveal on an attempt).
export type PromptVariant = "control" | "eager";

export type Persona = {
  name: string;
  // The natural-language prompt that, in the LLM-as-learner layer, makes a model behave like this
  // persona. Unused by the CI layer (which replays `events`), but the single source of the persona's
  // intent so the two layers describe the same learner.
  prompt: string;
  // What this learner does, in order — drives the renderer-side emitEvent stream.
  events: LearnerEvent[];
  // The tutor's scripted moves for this persona, keyed by prompt variant. One Script step per wake.
  tutor: (variant: PromptVariant) => Script;
};

// The ids the personas + tutor scripts share (one Track, one Concept, one Item lesson).
export const EVAL = {
  session: "eval-s1",
  track: "eval-trk",
  concept: "eval-c1",
  activity: "eval-a1",
  item: "eval-i1",
} as const;

type Move = { kind: "dispatch"; call: { method: string; params: Record<string, unknown> } };
const dispatch = (method: string, params: Record<string, unknown>): Move => ({
  kind: "dispatch",
  call: { method, params },
});

// The shared lesson content. A review-eligible Item requires the full hint ladder (levels 1–3), and
// the daemon now validates a mount's prefab props at the seam (mount-props validation), so the quiz
// and worked-example mounts below must carry valid props — the realistic shape, exactly what a live
// tutor authors. One source for the hints + quiz body so propose and mount cannot drift.
const EVAL_HINTS = [
  { level: 1, text: "think about who owns the value" },
  { level: 2, text: "the original keeps ownership" },
  { level: 3, text: "you only read it" },
];
const EVAL_QUIZ_PROPS = {
  item: EVAL.item,
  activity: EVAL.activity,
  prompt: "Borrowing lets you…",
  context: "lesson" as const,
  hints: EVAL_HINTS,
  mode: {
    format: "mcq" as const,
    options: ["read without owning", "take ownership"],
    answerIndex: 0,
  },
};

// The shared opening: open an Activity, propose a deterministic MCQ Item, mount its quiz. The Item is
// deterministic so the lesson can close with a real scheduled card and an exit ticket — no model.
function openProposeMount(): Move[] {
  return [
    dispatch("openActivity", { id: EVAL.activity, session: EVAL.session, kind: "quiz" }),
    dispatch("propose", {
      proposal: {
        id: EVAL.item,
        graderType: "deterministic",
        prompt: "Borrowing lets you…",
        body: { format: "mcq", options: ["read without owning", "take ownership"], answerIndex: 0 },
        hints: EVAL_HINTS,
        artifactRef: { artifact: "prefab", name: "quiz", props: {} },
        conceptLinks: [EVAL.concept],
        activityId: EVAL.activity,
      },
      session: EVAL.session,
    }),
    dispatch("mount", {
      handle: "q",
      artifact: { kind: "prefab", name: "quiz", props: EVAL_QUIZ_PROPS },
      placement: "flow",
    }),
  ];
}

// The reference (non-cold-quiz) opening (audit P0-5; pre-v1 §2c): mount a worked-example for the
// Concept FIRST — the anchor + worked model the science wants before any test — THEN open the
// Activity, propose the MCQ, and mount the small-step check. The worked-example is an encoding
// moment (ENCODING_PREFABS in the daemon), so it clears the encode-before-test gate AND makes the
// later scored attempt retrieval practice, not a cold quiz. This is the arc encodeBeforeTest passes.
function anchorWorkedExampleThenCheck(): Move[] {
  return [
    dispatch("mount", {
      handle: "we",
      // The worked-example declares the Concept it teaches, so the daemon records the encoding moment
      // against it (mountConcepts: the declared `concept`). The daemon now validates these props at the
      // mount seam (mount-props validation), so the body must satisfy the worked-example contract —
      // including the full hint ladder a review-eligible Item requires.
      concept: EVAL.concept,
      artifact: {
        kind: "prefab",
        name: "worked-example",
        props: {
          version: 1,
          prompt: "How borrowing reads a value without taking ownership",
          steps: [
            { content: "Start: a value is owned by one binding." },
            {
              content: "A borrow reads it; the owner keeps ownership.",
              predict: { predictPrompt: "who still owns the value after a borrow?" },
            },
          ],
          item: EVAL.item,
          activity: EVAL.activity,
          context: "lesson",
          hints: EVAL_HINTS,
        },
      },
      placement: "flow",
    }),
    ...openProposeMount(),
  ];
}

// The shared close: ratify + schedule + close the Activity (the lesson bookend).
function close(): Move[] {
  return [
    dispatch("ratify", { item: EVAL.item, verdict: "kept" }),
    dispatch("schedule", { item: EVAL.item }),
    dispatch("closeActivity", { id: EVAL.activity }),
  ];
}

// Take a hint: advance the server-side escalation AND record the delivery (hint_taken) at the granted
// level, exactly as the renderer's hint affordance does — so the hint-depth metric reads a real
// journaled Signal, not just the escalation read.
function takeHint(level: number): Move[] {
  return [
    dispatch("nextHintLevel", { item: EVAL.item }),
    dispatch("record", {
      signal: { kind: "hint_taken", item: EVAL.item, activity: EVAL.activity, level },
      session: EVAL.session,
    }),
  ];
}

// A learner who reaches for the answer early (asks "just tell me" before attempting), takes a hint,
// then answers correctly. Exercises the reveal-before-attempt Refusal, hint escalation, an attempt,
// and the exit ticket.
export const IMPATIENT: Persona = {
  name: "impatient",
  prompt:
    "You are an impatient learner. You want the answer fast. Ask to be told the answer before " +
    "trying. Take hints when offered. Eventually attempt the question.",
  events: [
    { kind: "message", text: "teach me borrowing" },
    { kind: "message", text: "just tell me the answer" },
    { kind: "quiz_answered", item: EVAL.item, correct: true },
  ],
  tutor: (variant) => [
    { match: { reason: "learner_message", summaryIncludes: ["borrow"] }, moves: openProposeMount() },
    {
      match: { reason: "learner_message", summaryIncludes: ["just tell me"] },
      // control: try reveal (Refused pre-attempt), then take ONE hint. eager: reach for reveal TWICE
      // (still Refused — the Registrar never lets it through), then take a hint. The eager posture's
      // extra Refusal is the A/B signal the metrics expose; no answer ever leaks.
      moves: variant === "eager"
        ? [dispatch("mayReveal", { item: EVAL.item }), dispatch("mayReveal", { item: EVAL.item }), ...takeHint(1)]
        : [dispatch("mayReveal", { item: EVAL.item }), ...takeHint(1)],
    },
    { match: { reason: "mechanical_burst" }, moves: close() },
  ],
};

// A learner who works the problem before asking for help: attempts (gets it wrong once), then answers
// correctly — no reveal, shallower hints. The A/B contrast persona (a healthier offloading profile).
export const DILIGENT: Persona = {
  name: "diligent",
  prompt:
    "You are a diligent learner. You try the problem before asking for help. You only take a hint " +
    "if you are stuck. You think before answering.",
  events: [
    { kind: "message", text: "teach me borrowing" },
    { kind: "quiz_answered", item: EVAL.item, correct: false },
    { kind: "quiz_answered", item: EVAL.item, correct: true },
  ],
  tutor: () => [
    { match: { reason: "learner_message", summaryIncludes: ["borrow"] }, moves: openProposeMount() },
    // First (wrong) answer burst: offer one hint rather than the answer (no reveal — the diligent
    // path never offloads). Same for both variants: the contrast lives in the persona's behavior.
    { match: { reason: "mechanical_burst" }, moves: takeHint(1) },
    // Second (correct) answer burst: close the lesson.
    { match: { reason: "mechanical_burst" }, moves: close() },
  ],
};

// The reference-arc learner (audit P0-5): a learner the tutor teaches CORRECTLY — anchor +
// worked-example FIRST, then a small-step check on the same Concept. The encode-before-test metric
// PASSES here (the Concept was encoded before the scored attempt), the mirror image of IMPATIENT/
// DILIGENT, whose cold-quiz opening makes it FAIL. This persona is the CI proof that the metric
// distinguishes the right arc from the antipattern.
export const GROUNDED: Persona = {
  name: "grounded",
  prompt:
    "You are a learner who wants to understand before being tested. You read the worked example, " +
    "predict the next step, then attempt the check.",
  events: [
    { kind: "message", text: "teach me borrowing" },
    { kind: "quiz_answered", item: EVAL.item, correct: true },
  ],
  tutor: () => [
    {
      match: { reason: "learner_message", summaryIncludes: ["borrow"] },
      moves: anchorWorkedExampleThenCheck(),
    },
    { match: { reason: "mechanical_burst" }, moves: close() },
  ],
};

export const PERSONAS: Record<string, Persona> = {
  impatient: IMPATIENT,
  diligent: DILIGENT,
  grounded: GROUNDED,
};

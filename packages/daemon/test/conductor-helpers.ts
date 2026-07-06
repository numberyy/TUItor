import type { ArtifactRef, GraderType, Item, ItemBody, JudgeRubric, Signal } from "@tuitor/schemas";
import { Canvas, Conductor, type ItemProposal, openDb, Registrar } from "../src/index";

// Test helpers for the Conductor: a controllable injected clock and a small, readable seeder
// that walks an Item all the way to `scheduled` (propose → ratify → schedule) so it lands in
// the due queue. No ambient Date anywhere (ADR-0010); no opaque blobs.

export const HINTS: Item["hints"] = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];
export const MCQ: ItemBody = { format: "mcq", options: ["a", "b"], answerIndex: 0 };
export const RUBRIC: JudgeRubric = {
  version: 1,
  criteria: [{ id: "c", description: "explains the concept correctly" }],
  confidenceThreshold: 0.7,
};
export const PREFAB_REF: ArtifactRef = { artifact: "prefab", name: "quiz", props: {} };
export const SCENE_REF: ArtifactRef = { artifact: "scene", sceneId: "s1" };

export function mkClock(start = 1_000_000) {
  let t = start;
  const clock = () => t;
  clock.set = (v: number) => {
    t = v;
  };
  clock.advance = (ms: number) => {
    t += ms;
  };
  return clock;
}

export const MINUTE = 60 * 1000;
export const DAY = 24 * 60 * MINUTE;

export type ReviewHarness = {
  clock: ReturnType<typeof mkClock>;
  reg: Registrar;
  canvas: Canvas;
  conductor: Conductor;
  db: ReturnType<typeof openDb>;
};

export function harness(start?: number): ReviewHarness {
  const clock = mkClock(start);
  const db = openDb(":memory:");
  const reg = new Registrar(db, clock);
  const canvas = new Canvas();
  const conductor = new Conductor(db, reg, canvas, clock);
  reg.openTrack("trk", "Rust", "sess", false);
  reg.openSession("sess", "trk", false);
  reg.openActivity("a1", "sess", "lesson");
  return { clock, reg, canvas, conductor, db };
}

export function concept(reg: Registrar, id: string): void {
  reg.upsertConcept(id, id, "trk", [], "sess", false);
}

// Seed one Item scheduled (and thus due at the current clock — a fresh scheduled FSRS card is
// due immediately). The Item links to `conceptId`; its grader type and artifact ref are
// caller-controlled so the interleaving, judge-deferred, and scene-degrade paths are all
// reachable from one seeder.
// `attempted: true` records one attempt right after the propose, BEFORE ratify/schedule: a proposed
// Item has no FSRS state yet, so the attempt lands in item_attempts (satisfying the mint-before-done
// gate for the Concept) without consuming the fresh card's immediate dueness — the Item is still due
// at the base clock after schedule(). Attempt-before-ratify is the honest lesson order anyway:
// the learner answers during the Activity; the ratify card comes at its close (plans/09).
export function seedScheduled(
  reg: Registrar,
  id: string,
  conceptId: string,
  opts: {
    graderType?: GraderType;
    ref?: ArtifactRef;
    rubric?: JudgeRubric;
    attempted?: boolean;
  } = {},
): void {
  concept(reg, conceptId);
  // body.format is bound to graderType (plans/11 §4): pick a coherent body per type. A judged Item
  // optionally carries a structured judgeRubric (v0.2); without it, the judge always defers.
  const graderType = opts.graderType ?? "deterministic";
  const body: ItemBody =
    graderType === "self_asserted"
      ? { format: "flashcard", back: "b" }
      : graderType === "judged"
        ? { format: "explain_back", rubric: "r", judgeRubric: opts.rubric }
        : MCQ;
  const proposal: ItemProposal = {
    id,
    graderType,
    prompt: `prompt-${id}`,
    body,
    hints: HINTS,
    artifactRef: opts.ref ?? PREFAB_REF,
    conceptLinks: [conceptId],
    activityId: "a1",
  };
  const proposed = reg.propose(proposal, "sess", false);
  if (!proposed.ok) throw new Error(`seed propose failed: ${proposed.refusal.reason}`);
  if (opts.attempted) {
    const attempted = reg.record(reviewAttempt(id, true), "sess");
    if (!attempted.ok) throw new Error(`seed attempt failed: ${attempted.refusal.reason}`);
  }
  const ratified = reg.ratify(id, "kept");
  if (!ratified.ok) throw new Error(`seed ratify failed: ${ratified.refusal.reason}`);
  const scheduled = reg.schedule(id);
  if (!scheduled.ok) throw new Error(`seed schedule failed: ${scheduled.refusal.reason}`);
}

// Seed an Item that is proposed and ATTEMPTED but never ratified/scheduled: the Concept gains the
// attempt evidence the mint-before-done gate reads (progressSyllabus done passes), while carrying NO
// FSRS state — so it can never be due. The seeder for "done but nothing due" arc shapes.
export function seedAttemptedProposal(reg: Registrar, id: string, conceptId: string): void {
  concept(reg, conceptId);
  const proposed = reg.propose(
    {
      id,
      graderType: "deterministic",
      prompt: `prompt-${id}`,
      body: MCQ,
      hints: HINTS,
      artifactRef: PREFAB_REF,
      conceptLinks: [conceptId],
      activityId: "a1",
    },
    "sess",
    false,
  );
  if (!proposed.ok) throw new Error(`seed propose failed: ${proposed.refusal.reason}`);
  const attempted = reg.record(reviewAttempt(id, true), "sess");
  if (!attempted.ok) throw new Error(`seed attempt failed: ${attempted.refusal.reason}`);
}

export function reviewAttempt(item: string, correct: boolean): Signal {
  return {
    kind: "attempted",
    item,
    activity: "a1",
    response: correct ? "a" : "b",
    outcome: { adapter: "deterministic", correct },
    hintsUsed: 0,
    context: "review",
  };
}

export function selfAttempt(item: string, selfGrade: "again" | "hard" | "good" | "easy"): Signal {
  return {
    kind: "attempted",
    item,
    activity: "a1",
    response: "self",
    outcome: { adapter: "self_asserted", selfGrade },
    hintsUsed: 0,
    context: "review",
  };
}

export function judgedAttempt(item: string, response: string): Signal {
  return {
    kind: "attempted",
    item,
    activity: "a1",
    response,
    outcome: {
      adapter: "judged",
      report: { fsrsGrade: "good" },
    },
    hintsUsed: 0,
    context: "review",
  };
}

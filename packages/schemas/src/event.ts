import { z } from "zod";

// The raw event stream (CONTEXT: event vs Signal — "the harness emits events; the Registrar
// accepts Signals"). EventDigest consumes this stream and composes Digests from it plus
// Registrar records (doc 6 §4). An event is a UI happening with a timestamp from the injected
// clock; it may *produce* a Signal but is not one. It carries the kinds the wake policy needs: a
// learner message (immediate wake), and the mechanical-burst kinds (quiz answers, walkthrough steps)
// that coalesce. Hint/reveal are NOT events: those facts reach the agent durably via the
// record-shaped struggle picture (hintDepth / immediateRevealRate, derived from Episode moments), so
// a parallel event would only duplicate them (P1-9). Unknown kind = parse failure; new kinds are
// appended to the union, never overloaded.

// v2 drops the never-emitted hint_requested/answer_revealed members from the Event union and EventKind
// (P1-9): hint/reveal facts reach the agent durably via the record-shaped struggle picture, so the
// parallel events were dead vocabulary. Removing union members changes the schema shape, so the version
// bumps in lockstep with WAKE_POLICY_VERSION (which bumped for the same removal) — the version honestly
// tracks the shape. Backward-compatible for parsing existing journals (those events were never emitted).
export const EVENT_VERSION = 2;

// A learner-authored message — the only event that wakes the agent immediately (doc 6 §4).
const LearnerMessage = z.object({
  kind: z.literal("learner_message"),
  atMs: z.number().int().nonnegative(),
  text: z.string(),
});

// Mechanical interactions that coalesce into a burst rather than waking the agent each time.
// They carry just enough to summarise: which item, and (for an answer) whether it landed.
const QuizAnswered = z.object({
  kind: z.literal("quiz_answered"),
  atMs: z.number().int().nonnegative(),
  item: z.string(),
  correct: z.boolean(),
});

// A Scene-walkthrough step transition (v0.2 gate steps). Renderer-local navigation that the
// agent learns its position from via Digests — it coalesces, never an immediate wake (a learner
// stepping through a walkthrough must not wake the tutor per step). The authoritative Canvas step
// state is moved only by the `advanceStep` route; this event is the wake-economy echo, never the
// state mutation (a renderer event must not be able to cross a gate — pedagogy lives in protocol).
const StepAdvanced = z.object({
  kind: z.literal("step_advanced"),
  atMs: z.number().int().nonnegative(),
  handle: z.string(),
  from: z.number().int().min(-1),
  to: z.number().int().min(-1),
});

// A Generated Component crashed and was floored by the renderer's PluginHost (v0.3 prereqs §2; M5).
// It carries the traceback to the agent's next Digest so the agent can repair (the repair budget) or
// ladder to T2 — the only event whose payload the agent acts on to FIX something, so it wakes
// immediately (a floored pane is a broken lesson surface, not a coalescible mechanical burst). `phase`
// says where it threw (load/mount/render); the traceback never reaches the learner's screen (the Floor
// shows the description), only the agent. Renderer-emitted, like the other UI events.
const ComponentCrash = z.object({
  kind: z.literal("component_crash"),
  atMs: z.number().int().nonnegative(),
  handle: z.string(),
  name: z.string(),
  version: z.string(),
  phase: z.enum(["load", "mount", "render"]),
  traceback: z.string(),
});

export const Event = z.discriminatedUnion("kind", [
  LearnerMessage,
  QuizAnswered,
  StepAdvanced,
  ComponentCrash,
]);
export type Event = z.infer<typeof Event>;

// The closed set of event kinds the wake policy table is keyed by (the policy itself lives in
// the daemon's EventDigest, data not schema). Exported so the policy's exhaustiveness can be
// asserted against the union.
export const EventKind = z.enum([
  "learner_message",
  "quiz_answered",
  "step_advanced",
  "component_crash",
]);
export type EventKind = z.infer<typeof EventKind>;

import { z } from "zod";
import { CodeActivity, HintLadder, Item } from "./item";
import { RunResult } from "./runcode";
import { NodeState, Scene, ScenePatch } from "./scene";
import { AttemptContext } from "./signal";
import { SyllabusStatus } from "./syllabus";
import { WorkedExampleProps as WorkedExampleBody } from "./worked-example";

// The learner-facing advancement cue (G10) carried by an EXPLORATORY prefab: the one consistent line the
// renderer shows so the learner always knows how to proceed and that talking to the tutor stays reachable
// ("explore, then [enter] to continue — [tab] message tutor"). Unlike a quiz (which auto-advances on
// answer), an exploratory widget has no answer to grade, so the learner must explicitly continue (emitting
// the `widget_continue` wake). The cue text the renderer DEFAULTS to is the renderer's; this optional field
// lets the agent OVERRIDE the wording per widget ("drag both sliders, then [enter] to continue") — additive,
// absent ⇒ the renderer's default cue. Shared here so all exploratory prefabs read one shape, not a literal each.
export const ContinueCue = z.string().min(1);
export type ContinueCue = z.infer<typeof ContinueCue>;

// New canvas-prefab props (adaptive-canvas scope §4). The interactive-shell prefabs the taxonomy
// needs beyond the v0.1 assessment widgets and the worked-example: an execution stepper, a
// learner-paced animation transport, a manipulable parameter (slider) bound to a live redraw, and a
// persistent overview/map. Each follows the worked-example convention exactly — a `version` literal,
// a renderer-shared props schema (so the wire validation and the prefab's TS types cannot drift),
// and a `restore` block for warm resume (ADR-0013). No geometry ever crosses the seam: the agent
// describes intent + structure, the interpreter owns the pixels and the timing. Versioned/additive:
// a new field never bumps the literal (every prior props value still parses), an unknown variant
// still fails parse.

// --- Execution stepper (§4: code + stack/heap/vars + current line + step fwd/back) -------------
// The highest-value coding prefab: the learner pages through an execution trace, frame by frame,
// watching the machine state mutate against the highlighted current line. The agent authors the
// FRAMES (a deterministic trace it has already computed — no live interpreter in the render loop,
// the agent-out-of-render-loop invariant); the renderer renders + pages them. Engagement is the
// point (§3d): a frame may `predict` to gate its reveal behind a learner prediction, exactly like a
// worked-example step.

export const EXECUTION_STEPPER_VERSION = 1;

// One stack frame at a moment of execution: the function and the locals visible in it. `vars` is an
// ordered list (name → display value) so the render order is stable and the agent owns the value's
// string form (the trace is already computed; the renderer never evaluates anything).
export const StepperVar = z.object({ name: z.string(), value: z.string() }).strict();
export type StepperVar = z.infer<typeof StepperVar>;

export const StepperStackFrame = z
  .object({
    func: z.string(),
    vars: z.array(StepperVar),
  })
  .strict();
export type StepperStackFrame = z.infer<typeof StepperStackFrame>;

// One heap object at a moment of execution: an id (the reference the stack vars point at by value
// string), a kind label (e.g. "Array", "Node"), and its fields. The agent owns identity + shape; no
// addresses, no layout.
export const StepperHeapObject = z
  .object({
    id: z.string(),
    kind: z.string().optional(),
    fields: z.array(StepperVar),
  })
  .strict();
export type StepperHeapObject = z.infer<typeof StepperHeapObject>;

// One execution frame the learner pages to: the call stack (innermost last), the live heap, the
// 1-based current source line, and an optional note/output for this step. `predict`, when present,
// gates the reveal of this frame behind a learner prediction (study-then-predict, the engagement
// precondition §3d) exactly as WorkedExampleStep does.
export const ExecutionFrame = z
  .object({
    currentLine: z.number().int().positive(),
    stack: z.array(StepperStackFrame),
    heap: z.array(StepperHeapObject).optional(),
    note: z.string().optional(),
    output: z.string().optional(),
    predict: z.object({ predictPrompt: z.string() }).strict().optional(),
  })
  .strict();
export type ExecutionFrame = z.infer<typeof ExecutionFrame>;

export const ExecutionStepperProps = z
  .object({
    version: z.literal(EXECUTION_STEPPER_VERSION),
    source: z.string(),
    language: z.string(),
    frames: z.array(ExecutionFrame).min(1),
    // Optional per-widget advancement-cue override (G10). Absent ⇒ the renderer's default exploratory
    // cue. The widget_continue wake fires when the learner reaches the end and explicitly continues.
    continueCue: ContinueCue.optional(),
    // Warm-resume restore (ADR-0013): the frame index the learner had paged to (-1 = before any
    // frame, the base, mirroring the Scene/worked-example base-step convention) and any in-progress
    // prediction text. Absent on a fresh mount.
    restore: z
      .object({
        frame: z.number().int().min(-1).optional(),
        prediction: z.string().optional(),
      })
      .optional(),
  })
  .strict();
export type ExecutionStepperProps = z.infer<typeof ExecutionStepperProps>;

// --- Animation transport (§4: play/pause/scrub/step over any scene via useTimeline + diff/patch) -
// A learner-paced wrapper over a Scene's steps: the transport renders the wrapped Scene and gives
// the learner play/pause/step/scrub controls over its authored steps (the same Scene.steps the
// gated walkthrough already uses), folded by the interpreter via the existing sceneAtStep applier.
// `autoplayMs`, when present, is the per-step dwell for an auto-advance the learner can pause — never
// faster than comprehension (§3f: segmentation defeats the transient-information effect), and a gate
// step always halts autoplay (the renderer must stop at a gate; the engagement precondition wins).

export const ANIMATION_TRANSPORT_VERSION = 1;

export const AnimationTransportProps = z
  .object({
    version: z.literal(ANIMATION_TRANSPORT_VERSION),
    // The wrapped Scene (with its steps). The transport pages the learner through Scene.steps; the
    // interpreter folds each step with sceneAtStep — no separate frame format, the Scene IS the data.
    scene: Scene,
    // Optional auto-advance dwell per step in ms. Absent or 0 = step-only (the learner pages
    // manually). 0 is accepted as "off": the transport already treats it that way (a falsy dwell
    // never schedules a tick), and the agent naturally passes 0 to mean "no autoplay" — rejecting it
    // only floored the whole widget at the renderer (the daemon mounts props opaquely). A negative
    // dwell is still refused. The renderer must let the learner pause and halt at any gate regardless.
    autoplayMs: z.number().int().nonnegative().optional(),
    // Whether the learner may scrub backward/forward freely (default true at the renderer). A scene
    // whose steps cross a gate disallows scrubbing PAST an unattempted gate — enforced renderer-side
    // off the Scene's gate steps, not by this flag (the flag is only the learner-control affordance).
    scrubbable: z.boolean().optional(),
    // Optional per-widget advancement-cue override (G10). Absent ⇒ the renderer's default exploratory
    // cue. The widget_continue wake fires when the learner reaches the end and explicitly continues.
    continueCue: ContinueCue.optional(),
    restore: z
      .object({
        step: z.number().int().min(-1).optional(),
        playing: z.boolean().optional(),
      })
      .optional(),
  })
  .strict();
export type AnimationTransportProps = z.infer<typeof AnimationTransportProps>;

// --- Manipulable parameter / slider (§4: the PhET/Ciechanowski "drag and watch") ----------------
// One or more numeric parameters the learner drags, each redrawing a bound Scene. The agent supplies
// the parameter ranges AND a base Scene; for each combination of parameter values it can author a
// ScenePatch that redraws the Scene for that value (the bound redraw). Because the agent is out of
// the render loop, the redraw cannot call back to the model: the patches are AUTHORED UP FRONT, keyed
// by a discrete value on each parameter's range (continuous redraw is a later renderer upgrade; v1 is
// discrete stops). A parameter with no matching patch leaves the Scene at its base — never a crash.

export const MANIPULABLE_PARAM_VERSION = 1;

// One adjustable parameter: a labeled range with a step. `value` is the initial position. The
// renderer clamps to [min,max] and snaps to `step`; the agent never sends a position out of range.
export const Manipulable = z
  .object({
    id: z.string(),
    label: z.string(),
    min: z.number(),
    max: z.number(),
    step: z.number().positive(),
    value: z.number(),
    unit: z.string().optional(),
  })
  .strict();
export type Manipulable = z.infer<typeof Manipulable>;

// A pre-authored redraw: when the named parameter reaches `at`, apply `patch` to the base Scene. The
// renderer picks the binding whose `at` matches the snapped value; multiple parameters compose by
// applying each matching binding's patch in array order (deterministic).
export const ParamBinding = z
  .object({
    param: z.string(),
    at: z.number(),
    patch: ScenePatch,
  })
  .strict();
export type ParamBinding = z.infer<typeof ParamBinding>;

export const ManipulableParamProps = z
  .object({
    version: z.literal(MANIPULABLE_PARAM_VERSION),
    scene: Scene,
    params: z.array(Manipulable).min(1),
    bindings: z.array(ParamBinding),
    // Optional per-widget advancement-cue override (G10). Absent ⇒ the renderer's default exploratory
    // cue ("explore, then [enter] to continue"). The widget_continue wake fires on the explicit continue;
    // dragging the sliders stays tokenless (client-side patches), only the continue wakes the agent.
    continueCue: ContinueCue.optional(),
    restore: z
      .object({
        // The learner's last parameter positions by id, re-seeded on re-mount.
        values: z.array(z.object({ id: z.string(), value: z.number() }).strict()).optional(),
      })
      .optional(),
  })
  .strict();
export type ManipulableParamProps = z.infer<typeof ManipulableParamProps>;

// --- Persistent overview / map (§4: movable "you are here" + plan checklist) ---------------------
// The persistent surface a long-running curriculum keeps pinned: a small node-link map of the
// territory with a moving "you are here" marker, plus the plan checklist (the Syllabus rendered as
// progress). This is the curriculum's spine made visible (§3b) — the agent updates `youAreHere` and
// the checklist statuses as it progresses the Syllabus, via patch, so the marker moves without a
// re-mount. The map nodes reuse the diagram vocabulary (id + label + state); the checklist mirrors
// the SyllabusStatus the daemon already owns — re-declared as a literal union here so this module
// does not depend on the syllabus request schema (additive, same three states).

export const OVERVIEW_MAP_VERSION = 1;

export const MapNode = z
  .object({
    id: z.string(),
    label: z.string(),
    state: NodeState.optional(),
  })
  .strict();
export type MapNode = z.infer<typeof MapNode>;

export const MapEdge = z.object({ from: z.string(), to: z.string() }).strict();
export type MapEdge = z.infer<typeof MapEdge>;

// One checklist row: a Concept in the plan and its progress. Reuses SyllabusStatus (same package, same
// edge as the ./scene import above) so the plan widget and the daemon's Syllabus cannot drift on the
// status vocabulary (untouched/in_progress/done).
export const PlanItem = z
  .object({
    concept: z.string(),
    label: z.string(),
    status: SyllabusStatus,
  })
  .strict();
export type PlanItem = z.infer<typeof PlanItem>;

export const OverviewMapProps = z
  .object({
    version: z.literal(OVERVIEW_MAP_VERSION),
    title: z.string().optional(),
    nodes: z.array(MapNode),
    edges: z.array(MapEdge),
    // The id of the node the learner is currently at — the moving marker. Optional (no marker before
    // the first lesson). The agent patches THIS as it progresses, so the marker moves without re-mount.
    youAreHere: z.string().optional(),
    // The plan checklist (the Syllabus as progress). Optional so a bare map with no plan is valid.
    plan: z.array(PlanItem).optional(),
  })
  .strict();
export type OverviewMapProps = z.infer<typeof OverviewMapProps>;

// --- The v0.1 prefab props (the assessment/display widgets) ---------------------------------------
// The remaining prefab prop bodies, defined here so the SAME schema object validates a mount on both
// sides of the seam: the daemon validates a `{kind:"prefab"}` mount's props against PREFAB_PROPS_SCHEMAS
// before any pedagogy precondition runs (a schema-invalid mount is Refused with a named field, not
// silently floored at the renderer), and the renderer's registry sources its props column from this same
// map (object-identity), so the wire validation and the prefab's TS types cannot drift. Each schema
// reuses the package's component schemas (HintLadder/AttemptContext/Item/CodeActivity/RunResult/Scene)
// so the validation and the types stay one source. The R3 prefab props above are part of the map too.

const HintsField = { hints: HintLadder };
const AttemptFields = {
  item: z.string(),
  activity: z.string(),
  context: AttemptContext,
  ...HintsField,
};

export const MarkdownProps = z.object({ text: z.string() });
export const QuizProps = z.object({
  ...AttemptFields,
  prompt: z.string(),
  mode: z.discriminatedUnion("format", [
    z.object({
      format: z.literal("mcq"),
      options: z.array(z.string()),
      answerIndex: z.number().int(),
    }),
    z.object({ format: z.literal("short") }),
  ]),
  restore: z
    .object({ selected: z.number().int().optional(), typed: z.string().optional() })
    .optional(),
});
export const FlashcardProps = z.object({
  ...AttemptFields,
  front: z.string(),
  back: z.string(),
});
export const EditorProps = z.object({
  ...AttemptFields,
  prompt: z.string(),
  shape: CodeActivity,
  source: z.string(),
  language: z.enum(["js", "ts"]),
  region: z.object({ start: z.number().int(), end: z.number().int() }).optional(),
  restore: z.object({ text: z.string().optional() }).optional(),
});
export const RatifyProps = z.object({
  item: z.string(),
  prompt: z.string(),
  preview: z.string(),
  full: Item.optional(),
});
export const StatusBarProps = z.object({
  mastery: z.array(z.object({ concept: z.string(), mastery: z.number().optional() })),
  reviewDebt: z.number().optional(),
  usage: z.object({ totalTokens: z.number(), costUsd: z.number().optional() }).optional(),
  keys: z.string().optional(),
});
export const ExitTicketProps = z.object({
  session: z.string(),
  items: z.array(z.object({ item: z.string(), prompt: z.string() })),
});
export const OutputProps = z.object({
  source: z.string(),
  language: z.enum(["js", "ts"]),
  result: RunResult,
});
// The Scene prefab's props = a single Scene (adaptive-canvas R1: a data visual mounted as a
// first-class prefab). Reuses the package's Scene so the validation and the interpreter's types cannot
// drift.
export const SceneProps = z.object({ scene: Scene });
export const ExplainBackProps = z.object({
  verdictId: z.number().int(),
  prompt: z.string(),
  response: z.string(),
  notes: z.string(),
  misconceptions: z.array(z.string()),
});
// The worked-example wire shape = the shared body (version/prompt/steps/restore) composed with the
// standard attempt fields. `version` is the wire round-trip guard, not a render prop, so the transform
// validates it then strips it — the prefab's prop type carries no `version` (mirroring the renderer's
// historical shape, kept identical so the same object validates both sides).
export const WorkedExampleComposedProps = z
  .object({ ...AttemptFields, ...WorkedExampleBody.shape })
  .transform(({ version: _version, ...rest }) => rest);

// The single source of truth for prefab props (mount-props validation deepening). Keyed by the wire
// name a `{kind:"prefab"}` MountArtifact carries (the same keys as the renderer's PREFAB_NAMES). The
// daemon mount route looks a mount's props up here and Refuses an unknown name or a parse failure; the
// renderer's REGISTRY sources its props column from the SAME objects. A future prefab MUST be added on
// both sides (a coverage test asserts the keys match the renderer's PREFAB_NAMES), so the daemon and
// renderer can never silently diverge on what a mount's props must be.
export const PREFAB_PROPS_SCHEMAS: Record<string, z.ZodTypeAny> = {
  markdown: MarkdownProps,
  quiz: QuizProps,
  flashcard: FlashcardProps,
  editor: EditorProps,
  ratify: RatifyProps,
  statusbar: StatusBarProps,
  exitticket: ExitTicketProps,
  output: OutputProps,
  scene: SceneProps,
  // The hint card reuses the markdown shape (a hint is a markdown card) — same object the renderer binds.
  hint: MarkdownProps,
  "explain-back": ExplainBackProps,
  "worked-example": WorkedExampleComposedProps,
  "execution-stepper": ExecutionStepperProps,
  "animation-transport": AnimationTransportProps,
  "manipulable-param": ManipulableParamProps,
  "overview-map": OverviewMapProps,
};

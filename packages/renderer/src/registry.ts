import {
  AnimationTransportProps as AnimationTransportBody,
  AttemptContext,
  CodeActivity,
  ExecutionStepperProps as ExecutionStepperBody,
  HintLadder,
  Item,
  ManipulableParamProps as ManipulableParamBody,
  type MountArtifact,
  OverviewMapProps as OverviewMapBody,
  type Placement,
  RunResult,
  Scene,
  WorkedExampleProps as WorkedExampleBody,
} from "@tuitor/schemas";
import { z } from "zod";
import type { PrefabDef } from "./prefab";
import { animationTransportPrefab } from "./prefabs/animation-transport";
import { editorPrefab } from "./prefabs/editor";
import { executionStepperPrefab } from "./prefabs/execution-stepper";
import { exitTicketPrefab } from "./prefabs/exitticket";
import { explainBackPrefab } from "./prefabs/explainback";
import { flashcardPrefab } from "./prefabs/flashcard";
import { manipulableParamPrefab } from "./prefabs/manipulable-param";
import { markdownPrefab } from "./prefabs/markdown";
import { outputPrefab } from "./prefabs/output";
import { overviewMapPrefab } from "./prefabs/overview-map";
import { quizPrefab } from "./prefabs/quiz";
import { ratifyPrefab } from "./prefabs/ratify";
import { scenePrefab } from "./prefabs/scene-prefab";
import { statusBarPrefab } from "./prefabs/statusbar";
import { workedExamplePrefab } from "./prefabs/worked-example";
import type { Shell } from "./shell";

// The prefab registry (live-session loop design §3). A Canvas `mount` op carries a MountArtifact
// `{kind:"prefab", name, props}` — props are an untyped JSON record off the wire — so resolving it
// to a live widget means TWO checks: the name must be a known prefab, and the record must parse
// against that prefab's props schema. Both are guards the live driver leans on so a malformed mount
// from the daemon never crashes the session: an unknown name OR invalid props degrades to a Floor (a
// plain markdown card naming the miss), the same posture the degradation ladder takes everywhere
// (T3→T2→T1→markdown, always lands somewhere useful). The schemas mirror each prefab's props type —
// reusing the schema package's component schemas (HintLadder, AttemptContext, …) so the validation
// and the TS types cannot drift.

const HintsField = { hints: HintLadder };
const AttemptFields = {
  item: z.string(),
  activity: z.string(),
  context: AttemptContext,
  ...HintsField,
};

const MarkdownProps = z.object({ text: z.string() });
const QuizProps = z.object({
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
const FlashcardProps = z.object({
  ...AttemptFields,
  front: z.string(),
  back: z.string(),
});
const EditorProps = z.object({
  ...AttemptFields,
  prompt: z.string(),
  shape: CodeActivity,
  source: z.string(),
  language: z.enum(["js", "ts"]),
  region: z.object({ start: z.number().int(), end: z.number().int() }).optional(),
  restore: z.object({ text: z.string().optional() }).optional(),
});
const RatifyProps = z.object({
  item: z.string(),
  prompt: z.string(),
  preview: z.string(),
  full: Item.optional(),
});
const StatusBarProps = z.object({
  mastery: z.array(z.object({ concept: z.string(), mastery: z.number().optional() })),
  reviewDebt: z.number(),
  usage: z.object({ totalTokens: z.number(), costUsd: z.number().optional() }).optional(),
});
const ExitTicketProps = z.object({
  session: z.string(),
  items: z.array(z.object({ item: z.string(), prompt: z.string() })),
});
const OutputProps = z.object({
  source: z.string(),
  language: z.enum(["js", "ts"]),
  result: RunResult,
});
// The Scene prefab's props = a single Scene (adaptive-canvas R1: a data visual mounted as a
// first-class prefab). Reuses the schema package's Scene so the validation and the interpreter's
// types cannot drift; invalid props degrade to a Floor like every other prefab, and a Scene that
// validates but throws mid-render still lands on the interpreter's text outline (mountScene's T2).
const SceneProps = z.object({ scene: Scene });
const ExplainBackProps = z.object({
  verdictId: z.number().int(),
  prompt: z.string(),
  response: z.string(),
  notes: z.string(),
  misconceptions: z.array(z.string()),
});
// The worked-example wire shape = the shared body (version/prompt/steps/restore, owned by the schema
// package so the validation and the prefab's TS types cannot drift) composed with the standard attempt
// fields, exactly as the other interactive prefabs compose AttemptFields. `version` is the wire
// round-trip guard, not a render prop, so the transform validates it then strips it — the prefab's prop
// type carries no `version`.
const WorkedExampleProps = z
  .object({ ...AttemptFields, ...WorkedExampleBody.shape })
  .transform(({ version: _version, ...rest }) => rest);

// The slice-R3 canvas prefabs. Each props schema IS the schema package's prop body (version +
// structure owned there), so the wire validation and the prefab's TS types cannot drift — the prefab
// prop type carries the `version` round-trip guard, unlike worked-example which strips it. Invalid
// props degrade to a Floor like every other prefab; a valid prop whose render throws still lands on
// the prefab's own markdown outline (the degradation ladder always lands).
const ExecutionStepperProps = ExecutionStepperBody;
const AnimationTransportProps = AnimationTransportBody;
const ManipulableParamProps = ManipulableParamBody;
const OverviewMapProps = OverviewMapBody;

// One registry entry: the prefab def plus the props schema the wire record is validated against.
// Bundled as `unknown` props because the union of prefab prop types is heterogeneous; `resolve`
// re-narrows by parsing before the (already type-checked) def.mount is called. `interactive` marks a
// prefab that takes keyboard input (a quiz attempt, a self-grade, an edit) — the live driver focuses
// the most-recently-mounted interactive artifact so a keyboard learner can answer it (F-FOCUS); a
// passive display (markdown, the status bar, a run-output card) is never the focus target.
type Entry<P> = { def: PrefabDef<P>; props: z.ZodType<P>; interactive: boolean };

function entry<P>(def: PrefabDef<P>, props: z.ZodType<P>, interactive = false): Entry<P> {
  return { def, props, interactive };
}

// The fixed catalog of prefabs the live Canvas can mount by name. Keyed by the prefab's wire name
// (the MountArtifact `name`) — NOT the manifest name necessarily, though they match today. Adding a
// prefab is one line here plus its module; nothing else in the driver changes.
const REGISTRY: Record<string, Entry<unknown>> = {
  markdown: entry(markdownPrefab, MarkdownProps) as Entry<unknown>,
  quiz: entry(quizPrefab, QuizProps, true) as Entry<unknown>,
  flashcard: entry(flashcardPrefab, FlashcardProps, true) as Entry<unknown>,
  editor: entry(editorPrefab, EditorProps, true) as Entry<unknown>,
  ratify: entry(ratifyPrefab, RatifyProps, true) as Entry<unknown>,
  statusbar: entry(statusBarPrefab, StatusBarProps) as Entry<unknown>,
  exitticket: entry(exitTicketPrefab, ExitTicketProps, true) as Entry<unknown>,
  output: entry(outputPrefab, OutputProps) as Entry<unknown>,
  // A canvas visual (chart/heatmap/timeline/comparison-table/any scene node) mounted as a
  // first-class prefab. Display-only — the learner does not type into it (a stepped/gated visual is
  // the animation transport's job), so it is not a Tab focus target.
  scene: entry(scenePrefab, SceneProps) as Entry<unknown>,
  hint: entry(markdownPrefab, MarkdownProps) as Entry<unknown>,
  "explain-back": entry(explainBackPrefab, ExplainBackProps, true) as Entry<unknown>,
  // INTERACTIVE but an ENCODING event, not an assessment (audit P0-2): the learner walks/predicts; the
  // daemon records the mount as encoding so a later quiz on the same Concept clears the encode-before-test
  // gate (audit P0-1). It is the Tab target like any interactive prefab so a keyboard learner can drive it.
  "worked-example": entry(workedExamplePrefab, WorkedExampleProps, true) as Entry<unknown>,
  // Slice-R3 canvas prefabs. The stepper, the transport, and the manipulable take keyboard input
  // (step/predict, play/scrub, slider nudges), so they are Tab focus targets. The overview map is the
  // pinned persistent surface — display-only and re-mounted on each refresh like the status bar, so it
  // is registered NON-interactive (a refresh must never steal the Tab target from an active lesson
  // widget). When the live driver wires it as a revisit surface (G13/I3 — onRevisit + a non-empty plan)
  // the driver tracks it as the FALLBACK Tab target (active() returns it when no lesson widget holds
  // focus), so a learner can Tab to it to go back across the lesson without the refresh-clobber an
  // unconditional interactive:true would cause.
  "execution-stepper": entry(executionStepperPrefab, ExecutionStepperProps, true) as Entry<unknown>,
  "animation-transport": entry(
    animationTransportPrefab,
    AnimationTransportProps,
    true,
  ) as Entry<unknown>,
  "manipulable-param": entry(manipulableParamPrefab, ManipulableParamProps, true) as Entry<unknown>,
  "overview-map": entry(overviewMapPrefab, OverviewMapProps) as Entry<unknown>,
};

export const PREFAB_NAMES = Object.keys(REGISTRY);

// The result of resolving a `{kind:"prefab"}` MountArtifact: a `mountOn` closure that binds the
// validated props to its def and mounts it through Shell.mount (true reuse — the driver never
// rebuilds the mount path). `floored` is true when the artifact could not resolve, so the closure
// mounts a Floor instead; the driver reads it only to log/observe the degradation. The prefab's
// prop type is closed over inside `mountOn`, so the heterogeneous prop union never escapes here.
export type Resolved = {
  floored: boolean;
  reason?: string;
  // Whether this prefab takes keyboard input (F-FOCUS): the live driver focuses the most-recently-
  // mounted interactive artifact so a keyboard learner can answer it. A Floor is never interactive.
  interactive: boolean;
  mountOn(
    shell: Shell,
    placement: Placement,
    // The explicit-continue seam (G10/G11): forwarded to Shell.mount so an exploratory prefab can emit
    // a widget_continue wake. The live driver supplies it (handle + clock); absent on the Floor path.
    onContinue?: () => void,
    // The revisit seam (G13/I3): forwarded to Shell.mount so the overview-map can wake the agent to
    // re-open a prior Concept. The live driver supplies it; absent on the Floor path and non-map prefabs.
    onRevisit?: (concept: string) => void,
  ): { id: string; renderable: import("@opentui/core").Renderable };
};

// Resolve a prefab mount: look up the name, validate the props, and bind a mounter. An unknown name,
// a props parse failure, or a non-prefab kind yields a Floor mounter (a plain markdown card naming
// the miss) — the degradation ladder's floor, a visible card, never a crash or a silent drop. This
// is the only place wire props are trusted against a schema before a prefab runs (the daemon
// validated the route input, but a delivered op is re-validated here too — defence on the live path).
export function resolveArtifact(artifact: MountArtifact): Resolved {
  const floor = (reason: string): Resolved => ({
    floored: true,
    reason,
    interactive: false,
    mountOn: (shell, placement) =>
      shell.mount(
        markdownPrefab,
        { text: `**(could not render an artifact)**\n\n${reason}` },
        placement,
      ),
  });
  if (artifact.kind !== "prefab") {
    return floor(`cannot mount a ${artifact.kind} artifact as a prefab`);
  }
  const found = REGISTRY[artifact.name];
  if (!found) return floor(`unknown prefab "${artifact.name}"`);
  const parsed = found.props.safeParse(artifact.props);
  if (!parsed.success) {
    return floor(`prefab "${artifact.name}" props invalid: ${parsed.error.message}`);
  }
  return {
    floored: false,
    interactive: found.interactive,
    mountOn: (shell, placement, onContinue, onRevisit) =>
      shell.mount(found.def, parsed.data, placement, onContinue, onRevisit),
  };
}

import { type MountArtifact, type Placement, PREFAB_PROPS_SCHEMAS } from "@tuitor/schemas";
import type { z } from "zod";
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

// One registry entry: the prefab def plus the props schema the wire record is validated against.
// Bundled as `unknown` props because the union of prefab prop types is heterogeneous; `resolve`
// re-narrows by parsing before the (already type-checked) def.mount is called. `interactive` marks a
// prefab that takes keyboard input (a quiz attempt, a self-grade, an edit) — the live driver focuses
// the most-recently-mounted interactive artifact so a keyboard learner can answer it (F-FOCUS); a
// passive display (markdown, the status bar, a run-output card) is never the focus target. The `props`
// schema is the SAME object the daemon's PREFAB_PROPS_SCHEMAS holds (object-identity, asserted by a
// parity test), so the mount-time daemon check and this live-path re-check can never drift.
type Entry<P> = { def: PrefabDef<P>; props: z.ZodType<P>; interactive: boolean };

// Build an entry sourcing its props schema from the single source of truth (PREFAB_PROPS_SCHEMAS,
// keyed by the same wire name). The map value is the heterogeneous `z.ZodTypeAny`; the cast re-narrows
// it to the def's prop type, exactly as the historical inline `entry(def, Schema)` did — the entry is
// then bundled as `Entry<unknown>` and `resolve` re-parses before `def.mount` runs.
function entry<P>(name: string, def: PrefabDef<P>, interactive = false): Entry<unknown> {
  return { def, props: PREFAB_PROPS_SCHEMAS[name] as z.ZodType<P>, interactive } as Entry<unknown>;
}

// The fixed catalog of prefabs the live Canvas can mount by name. Keyed by the prefab's wire name
// (the MountArtifact `name`) — NOT the manifest name necessarily, though they match today. Adding a
// prefab is one line here plus its module plus its PREFAB_PROPS_SCHEMAS entry (a coverage test fails
// otherwise); nothing else in the driver changes.
const REGISTRY: Record<string, Entry<unknown>> = {
  markdown: entry("markdown", markdownPrefab),
  quiz: entry("quiz", quizPrefab, true),
  flashcard: entry("flashcard", flashcardPrefab, true),
  editor: entry("editor", editorPrefab, true),
  ratify: entry("ratify", ratifyPrefab, true),
  statusbar: entry("statusbar", statusBarPrefab),
  exitticket: entry("exitticket", exitTicketPrefab, true),
  output: entry("output", outputPrefab),
  // A canvas visual (chart/heatmap/timeline/comparison-table/any scene node) mounted as a
  // first-class prefab. Display-only — the learner does not type into it (a stepped/gated visual is
  // the animation transport's job), so it is not a Tab focus target.
  scene: entry("scene", scenePrefab),
  hint: entry("hint", markdownPrefab),
  "explain-back": entry("explain-back", explainBackPrefab, true),
  // INTERACTIVE but an ENCODING event, not an assessment (audit P0-2): the learner walks/predicts; the
  // daemon records the mount as encoding so a later quiz on the same Concept clears the encode-before-test
  // gate (audit P0-1). It is the Tab target like any interactive prefab so a keyboard learner can drive it.
  "worked-example": entry("worked-example", workedExamplePrefab, true),
  // Slice-R3 canvas prefabs. The stepper, the transport, and the manipulable take keyboard input
  // (step/predict, play/scrub, slider nudges), so they are Tab focus targets. The overview map is the
  // pinned persistent surface — display-only and re-mounted on each refresh like the status bar, so it
  // is registered NON-interactive (a refresh must never steal the Tab target from an active lesson
  // widget). When the live driver wires it as a revisit surface (G13/I3 — onRevisit + a non-empty plan)
  // the driver tracks it as the FALLBACK Tab target (active() returns it when no lesson widget holds
  // focus), so a learner can Tab to it to go back across the lesson without the refresh-clobber an
  // unconditional interactive:true would cause.
  "execution-stepper": entry("execution-stepper", executionStepperPrefab, true),
  "animation-transport": entry("animation-transport", animationTransportPrefab, true),
  "manipulable-param": entry("manipulable-param", manipulableParamPrefab, true),
  "overview-map": entry("overview-map", overviewMapPrefab),
};

export const PREFAB_NAMES = Object.keys(REGISTRY);

// The props schema the registry validates a given prefab name against — exposed so a parity test can
// assert object-identity against the daemon's PREFAB_PROPS_SCHEMAS (the single source of truth both
// sides bind), proving the live re-check and the mount-time daemon check can never use a divergent
// schema. Returns undefined for an unknown name (no entry), like REGISTRY itself.
export function prefabPropsSchema(name: string): z.ZodType<unknown> | undefined {
  return REGISTRY[name]?.props;
}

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
    // The completion-edge seam (felt-stuck forward affordance): forwarded to Shell.mount so a graded
    // prefab can tell the host it reached its terminal state (the host shows the [n] next-part hint). The
    // live driver supplies it for every interactive prefab; absent on the Floor path.
    onComplete?: () => void,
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
    mountOn: (shell, placement, onContinue, onRevisit, onComplete) =>
      shell.mount(found.def, parsed.data, placement, onContinue, onRevisit, onComplete),
  };
}

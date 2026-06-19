import type { BoxRenderable, RenderContext } from "@opentui/core";
import { MANIFEST_VERSION, type Manifest } from "@tuitor/schemas";
import type { DispatchClient } from "./client";

// A Prefab (CONTEXT: Prefab) is a hand-written widget at the top rung of the trust ladder
// (ADR-0021): same manifest schema as every artifact, but in v0.1 loaded as a plain import
// behind the Canvas — a shortcut, not a second mechanism. Each Prefab module exports a
// PrefabDef: the manifest (data, parseable without running the code) plus a `mount` that
// builds the renderable. `mount` is handed its props, the RenderContext (the opentui
// renderer), and the DispatchClient — the only path to learner memory. A Prefab decides
// nothing pedagogical; it renders, and on interaction it asks Dispatch.

export type PrefabMount<P> = {
  ctx: RenderContext;
  props: P;
  client: DispatchClient;
  // The explicit-continue seam (G10/G11). An EXPLORATORY prefab (manipulable-param /
  // animation-transport) has no answer to grade, so a quiz_answered wake never fires for it; the
  // learner advances by an explicit continue. When that happens the prefab calls `onContinue`, which
  // the live driver wires to emit a `widget_continue` event (with the daemon mount handle + the client
  // clock — both of which the prefab does not own, so the driver supplies the closure). Absent on a
  // non-live mount (playback/test/embedded), so an exploratory widget still renders + explores; only
  // the wake is inert there. Non-exploratory prefabs ignore it.
  onContinue?: () => void;
  // The revisit seam (G13/I3 — back-navigation across the lesson). The persistent overview-map is the
  // revisit surface: the learner selects a prior Concept and re-opens it. The renderer cannot re-draw a
  // past Concept's widgets on its own (the agent authored them; the transcript is append-only), so a
  // revisit WAKES the agent — the live driver wires `onRevisit(concept)` to a learner_message naming the
  // Concept (the same immediate-wake path the review-to-unlock re-mount uses), with the daemon handle/
  // clock the prefab does not own. Absent on a non-live mount: the map still renders + the cursor still
  // moves; only the revisit is inert. Prefabs that are not a revisit surface ignore it.
  onRevisit?: (concept: string) => void;
  // The completion-edge seam (felt-stuck forward affordance). A GRADED prefab (quiz/editor/flashcard/
  // worked-example/exit-ticket/explain-back/execution-stepper) fires this ONCE at the instant it crosses
  // into its terminal/complete state (submitted/graded/done, or the last step/frame), so the host can
  // surface the "[n] next part" hint by the message input. A one-shot edge signal, latched so a re-render
  // never re-fires it — not a per-frame poll. The live driver wires it to Shell.setNextPartHint(true).
  // Absent on a non-live mount (playback/test/embedded): the widget still completes; only the hint is inert.
  onComplete?: () => void;
};

export type PrefabDef<P> = {
  manifest: Manifest;
  // Build the root renderable for these props. The shell adds the result to the transcript
  // floor or a pinned pane per Placement; the Prefab owns its own subtree and key handling.
  mount(m: PrefabMount<P>): BoxRenderable;
};

// Build a v1 manifest with the fields a Prefab always fills the same way: blessed-by-being-
// shipped provenance (untainted, no birth session — Prefabs predate any session), no
// capability requests (a Prefab requests nothing beyond `none`; anything more needs the
// installed rung, enforced at Dispatch). The `description` is the Floor's source text
// (ADR-0007), so callers pass a real plain-English sentence.
export function prefabManifest(args: {
  name: string;
  description: string;
  propsSchema: Record<string, unknown>;
  events: Manifest["events"];
}): Manifest {
  return {
    manifestVersion: MANIFEST_VERSION,
    name: args.name,
    version: "1.0.0",
    description: args.description,
    propsSchema: args.propsSchema,
    events: args.events,
    capabilities: ["none"],
    provenance: { sessionId: "harness", tainted: false },
  };
}

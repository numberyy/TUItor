import { dim, fg, type StyledText, type TextChunk } from "@opentui/core";
import type { ContinueCue } from "@tuitor/schemas";
import { theme } from "../theme";

// The advancement-cue vocabulary (G10/I1 — the felt-stuck core). Every interactive prefab shows a
// consistent cue that tells the learner TWO things, always: how to PROCEED from this widget, and that
// talking to the tutor stays reachable while the widget holds focus. Today each prefab wrote its own
// footer ("[↑↓] pick slider"), which both varied widget-to-widget AND fully replaced the screen's only
// hint about the message input — so a focused learner could neither tell how to continue nor see that
// "[tab] message tutor" was even possible. This module owns the ONE shared cue shape so the wording is
// consistent and the message-tutor affordance is never dropped.
//
// The renderer owns the DEFAULT cue text per widget model (the schema's `continueCue` only carries an
// optional agent override). Two widget models exist:
//  - auto-advance: a quiz/flashcard/editor/worked-example/stepper grades or reveals on the learner's
//    action, which already wakes the agent — the cue names that action (e.g. "[enter] submit").
//  - exploratory: a manipulable-param / animation-transport has no answer to grade, so the learner
//    must EXPLICITLY continue; the default cue is "explore, then [enter] to continue".
// Every cue is suffixed with the message-tutor affordance so it stays discoverable under focus.

// The always-present message-tutor affordance (G10): the learner can Tab from a focused widget to the
// footer input at any depth (the host wires the Tab cycle; this is its visible, discoverable half).
export const MESSAGE_TUTOR_HINT = "[tab] message tutor";

// The renderer's DEFAULT exploratory cue (manipulable-param / animation-transport): the learner pokes
// at the widget tokenlessly, then presses [enter] to continue (which emits the widget_continue wake).
export const DEFAULT_EXPLORATORY_CUE = "explore, then [enter] to continue";

// The revisit cue (G13/I3): the overview-map as the back-navigation surface across the lesson. The
// learner moves a cursor over the plan checklist and presses [enter] to re-open a prior Concept (which
// wakes the agent to re-teach it). Shown only when the map is a live revisit surface (onRevisit wired).
export const REVISIT_CUE = "[↑↓] pick concept   [enter] revisit";

// Compose a widget's action cue with the standing message-tutor affordance into one dim footer line.
// `action` is the widget-model verb (the default or a per-widget override); the message-tutor hint is
// appended in muted, so the two read as "how to proceed · how to reach the tutor".
export function cueLine(action: string): StyledText {
  const chunks: TextChunk[] = [dim(action)];
  chunks.push(dim("   "), fg(theme.muted)(MESSAGE_TUTOR_HINT));
  return { chunks } as StyledText;
}

// The exploratory cue text (G10): the agent's per-widget `continueCue` override, or the renderer's
// default ("explore, then [enter] to continue"). Used by the exploratory prefabs so the override seam
// lives in one place.
export function exploratoryCue(override?: ContinueCue): string {
  return override ?? DEFAULT_EXPLORATORY_CUE;
}

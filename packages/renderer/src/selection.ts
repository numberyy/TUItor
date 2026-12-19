import type { CliRenderer, KeyEvent, Renderable } from "@opentui/core";

// The shared full-screen selection lifecycle behind runDashboard / runConceptMap. Both paint one
// selectable Renderable in the alternate screen, resolve once with the learner's choice (enter) or
// undefined (q/escape/Ctrl-C, or a signal that destroys the renderer), and tear themselves down on that
// choice so the caller can open the chosen Track/Concept next. `build` constructs the specific renderable wired to the supplied
// one-shot `finish`; this helper owns screenMode, the done-latch (off the Ctrl-C listener, remove +
// destroy the renderable, resolve), and root.add/focus. The renderer is supplied by the caller
// (created and destroyed there). One copy of the glue for every pre-Session selection screen.
export function runFullScreenSelect<T>(
  renderer: CliRenderer,
  build: (finish: (value: T | undefined) => void) => Renderable,
): Promise<T | undefined> {
  renderer.screenMode = "alternate-screen";
  return new Promise((resolve) => {
    let done = false;
    const onCtrlC = (k: KeyEvent): void => {
      if (k.ctrl && k.name === "c") finish(undefined);
    };
    const finish = (value: T | undefined): void => {
      if (done) return;
      done = true;
      renderer.keyInput.off("keypress", onCtrlC); // the listeners' lifetime matches the screen's
      renderer.off("destroy", onDestroy);
      renderer.root.remove(view);
      view.destroyRecursively();
      resolve(value);
    };
    const onDestroy = (): void => finish(undefined);
    const view = build(finish);
    renderer.root.add(view);
    view.focus();
    renderer.keyInput.on("keypress", onCtrlC);
    renderer.once("destroy", onDestroy);
  });
}

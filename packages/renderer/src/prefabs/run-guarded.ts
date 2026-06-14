import { fg, type StyledText, type TextRenderable } from "@opentui/core";
import { theme } from "../theme";

// The shared async busy-latch every interactive prefab runs its Dispatch actions through. `busy` is
// set before the await and always cleared in `finally`, so a rejected Dispatch call can never wedge the
// widget; the rejection is shown on the status line (loud failure, never swallowed by the `void` at the
// call site). One copy of the latch + loud-failure rule for all seven prefabs — the prefab passes its
// own busy accessor/mutator, its status line, and the action; component-review overrides the fail label.
export async function runGuarded(
  get: () => boolean,
  set: (b: boolean) => void,
  statusLine: TextRenderable,
  action: () => Promise<void>,
  failLabel = "action failed",
): Promise<void> {
  if (get()) return;
  set(true);
  try {
    await action();
  } catch (e) {
    statusLine.content = {
      chunks: [fg(theme.wrong)(`${failLabel}: ${(e as Error).message}`)],
    } as StyledText;
  } finally {
    set(false);
  }
}

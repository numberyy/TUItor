import { expect, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import { type WorkedExampleProps, workedExamplePrefab } from "../src/prefabs/worked-example";
import { mountInteractive, ScriptedClient } from "./helpers";

// Worked-example / step-reveal Prefab (audit P0-2): the first INTERACTIVE prefab that is an ENCODING
// event. Its default path is study-then-predict — a step with a `predict` shows the predict PROMPT and
// gates the reveal behind a learner prediction, the one mechanism that forces engagement before the
// answer. The golden frame below is exactly that study-then-predict state. Token-free: the prefab never
// calls Dispatch (the daemon records the MOUNT as encoding; the widget decides no pedagogy).

const PROPS: WorkedExampleProps = {
  item: "binary-search-midpoint",
  activity: "narrow-the-range",
  context: "lesson",
  hints: [{ level: 1, text: "h1" }],
  prompt: "Where does binary search look next?",
  steps: [
    { content: "We have a sorted array of 7 numbers; target = 19." },
    {
      content: "19 > 11, so the lower half is discarded. The next midpoint is index 5.",
      predict: { predictPrompt: "Which index does the next midpoint land on?" },
    },
  ],
};

function key(name: string): KeyEvent {
  return { name, ctrl: false, meta: false } as KeyEvent;
}

test("a worked example walks study-then-predict: the predict step shows the prompt and gates the reveal", async () => {
  const setup = await mountInteractive(workedExamplePrefab, PROPS, new ScriptedClient(), 78, 16);
  try {
    const root = setup.renderer.root.getRenderable("worked-example-binary-search-midpoint");
    expect(root).toBeDefined();
    const onKey = (k: KeyEvent) => root?.onKeyDown?.(k);

    // Base state: the prompt + a "start" affordance, no step content yet.
    await setup.renderOnce();
    let frame = setup.captureCharFrame();
    expect(frame).toContain("Where does binary search look next?");
    expect(frame).toContain("[space] start");

    // [space] starts → step 1 (a plain study step) reveals on entry and offers the next step.
    onKey(key("space"));
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    expect(frame).toContain("step 1/2");
    expect(frame).toContain("sorted array of 7 numbers");
    expect(frame).toContain("[space] next step");

    // [space] advances to the predict step → the predict PROMPT is shown, the content is HIDDEN behind
    // the gate, and the status invites a prediction. This is the study-then-predict golden frame.
    onKey(key("space"));
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    expect(frame).toContain("step 2/2");
    expect(frame).toContain("Which index does the next midpoint land on?"); // the predict prompt…
    expect(frame).toContain("predict ›"); // …with the prediction input…
    expect(frame).toContain("type your prediction, then [enter] to reveal");
    expect(frame).not.toContain("The next midpoint is index 5"); // …and the answer still GATED

    // Typing a prediction then [enter] commits it and reveals the step content (predict-then-reveal).
    for (const ch of "index 5") onKey(key(ch === " " ? "space" : ch));
    onKey(key("return"));
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    expect(frame).toContain("you predicted: index 5"); // the prediction is echoed…
    expect(frame).toContain("The next midpoint is index 5"); // …and the gated content is now revealed
    expect(frame).toContain("[space] finish"); // last step → finish affordance
  } finally {
    setup.dispose();
  }
});

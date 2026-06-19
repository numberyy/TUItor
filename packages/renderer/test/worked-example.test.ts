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

// Honest degradation (degradation-ladder invariant): a 0-step worked-example must NOT render as a
// misleading instant "done"/"end of the worked example" stub (which falsely implies completed study) and
// must NOT offer "[space] start" into an empty walk. The daemon precondition blocks authoring this, but a
// slip must degrade to an explicit empty placeholder, never a dead stub that strands the learner. (The
// renderer prop type permits steps:[]; only the wire schema requires min(1), which the daemon now owns as
// a teachable Refusal — this guard is the renderer floor under that.)
test("a 0-step worked example degrades to an honest empty placeholder, never a dead 'done' stub", async () => {
  const empty: WorkedExampleProps = { ...PROPS, steps: [] };
  const setup = await mountInteractive(workedExamplePrefab, empty, new ScriptedClient(), 78, 16);
  try {
    const root = setup.renderer.root.getRenderable("worked-example-binary-search-midpoint");
    expect(root).toBeDefined();

    await setup.renderOnce();
    let frame = setup.captureCharFrame();
    // The honest empty placeholder, in body and status…
    expect(frame).toContain("(this worked example has no steps to show)");
    expect(frame).toContain("nothing to walk");
    // …and NONE of the dead-stub / start-into-nothing strings.
    expect(frame).not.toContain("— end of the worked example —");
    expect(frame).not.toContain("done");
    expect(frame).not.toContain("[space] start");

    // [space] is a no-op on an empty walk (handleKey early-returns because `done` is true from the start),
    // so it never flips into the misleading terminal "done" state — the placeholder holds.
    root?.onKeyDown?.(key("space"));
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    expect(frame).toContain("(this worked example has no steps to show)");
    expect(frame).not.toContain("— end of the worked example —");
    expect(frame).not.toContain("done");
  } finally {
    setup.dispose();
  }
});

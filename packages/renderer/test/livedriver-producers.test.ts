import { expect, test } from "bun:test";
import type { CanvasOp } from "@tuitor/schemas";
import { LiveDriver } from "../src/livedriver";
import { markdownPrefab } from "../src/prefabs/markdown";
import { Shell } from "../src/shell";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

// Live-driver read-side producer tests (P1-5/P1-6/P1-8). These three producers were the audit's
// half-wired renderer ends: nothing read judgeDeferred to mount the explain-back self-grade (P1-5),
// approveComponent had no UI so a tainted-session T3 was dead (P1-6), and sessionUsage's read side was
// dead so the cost meter was computed-but-unsurfaced (P1-8). Each is exercised against a ScriptedClient
// (no daemon, no socket, no tokens) over a createTestRenderer Shell — golden char frames + the right
// Dispatch calls.

async function liveDriver(review = true): Promise<{
  shell: Shell;
  driver: LiveDriver;
  client: ScriptedClient;
  renderOnce: () => Promise<void>;
  frame: () => string;
  dispose: () => void;
}> {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  // A component seam with `review` so reviewComponent may mount the pane (P1-6). The load is never reached
  // by these producer tests (no generated_component mount), so a stub is fine.
  const driver = new LiveDriver(shell, client, "a1", {
    load: async () => ({ component: () => {} }),
    review,
  });
  return {
    shell,
    driver,
    client,
    renderOnce: setup.renderOnce,
    frame: setup.captureCharFrame,
    dispose: () => setup.renderer.destroy(),
  };
}

// ── P1-6: the review-to-unlock pane ──────────────────────────────────────────────────────────────────

const REVIEWABLE = {
  name: "viz",
  version: "1.0.0",
  source: "export const component = ({ ctx, container }) => { /* drawn here */ };",
};

test("reviewComponent mounts the review pane showing the source (P1-6 golden)", async () => {
  const { driver, renderOnce, frame, dispose } = await liveDriver();
  try {
    driver.reviewComponent(REVIEWABLE);
    await renderOnce();
    const f = frame();
    expect(f).toContain("viz@1.0.0"); // the identity the trust check named
    expect(f).toContain("drawn here"); // the source the human must read
    expect(f).toContain("[y]"); // the approve affordance the learner acts on
    expect(driver.active()).toBeDefined(); // it is the Tab target so a keyboard learner can drive it
    expect(f).toMatchSnapshot();
  } finally {
    dispose();
  }
});

test("approving in the pane calls approveComponent and fires onApproved, then drops the pane (P1-6)", async () => {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([
    { method: "approveComponent", reply: { ok: { approved: "viz@1.0.0", session: "s" } } },
  ]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1", {
    load: async () => ({ component: () => {} }),
    review: true,
  });
  try {
    let approved = false;
    driver.reviewComponent(REVIEWABLE, () => (approved = true));
    await setup.renderOnce();
    // Drive the pane's key handler directly (it is the active Tab target).
    const pane = driver.active() as unknown as {
      focus: () => void;
      onKeyDown?: (k: unknown) => void;
    };
    pane.focus();
    pane.onKeyDown?.({ name: "y", ctrl: false, meta: false });
    await settle();
    await setup.renderOnce();
    const call = client.last("approveComponent");
    // The approval carries the EXACT reviewed source (C2), not just the identity.
    expect(call?.params).toEqual({ name: "viz", version: "1.0.0", source: REVIEWABLE.source });
    expect(approved).toBe(true); // onApproved fired → the host re-drives the now-approved mount
    expect(driver.active()).toBeUndefined(); // the resolved pane is dropped (not a stale Tab target)
  } finally {
    setup.renderer.destroy();
  }
});

test("reviewComponent is a no-op when review is disabled (clean-session/test driver) (P1-6)", async () => {
  const { driver, renderOnce, frame, dispose } = await liveDriver(false);
  try {
    driver.reviewComponent(REVIEWABLE);
    await renderOnce();
    expect(frame()).not.toContain("viz@1.0.0"); // nothing to review-to-unlock when the seam is off
    expect(driver.active()).toBeUndefined();
  } finally {
    dispose();
  }
});

test("a delivered review_component op surfaces the review pane (the daemon TRIGGER → renderer) (P1-6)", async () => {
  const { driver, renderOnce, frame, dispose } = await liveDriver();
  try {
    // The daemon Refused a tainted-session fresh T3 and pushed this transient straight to the live sink.
    driver.apply({
      type: "review_component",
      name: "viz",
      version: "1.0.0",
      source: "export const component = () => { /* drawn here */ };",
    });
    await renderOnce();
    const f = frame();
    expect(f).toContain("viz@1.0.0"); // the pane the apply() handler mounted from the delivered op
    expect(f).toContain("drawn here"); // the source the human reviews
    expect(driver.active()).toBeDefined(); // it is the Tab target so a keyboard learner can drive it
  } finally {
    dispose();
  }
});

test("approving a delivered review_component wakes the agent to re-mount (emitEvent learner_message) (P1-6)", async () => {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([
    { method: "approveComponent", reply: { ok: { approved: "viz@1.0.0", session: "s" } } },
    { method: "emitEvent", reply: { ok: { ingested: true } } },
  ]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1", {
    load: async () => ({ component: () => {} }),
    review: true,
  });
  try {
    driver.apply({
      type: "review_component",
      name: "viz",
      version: "1.0.0",
      source: "export const component = () => {};",
    });
    await setup.renderOnce();
    const pane = driver.active() as unknown as {
      focus: () => void;
      onKeyDown?: (k: unknown) => void;
    };
    pane.focus();
    pane.onKeyDown?.({ name: "y", ctrl: false, meta: false });
    await settle();
    // The approval landed AND the re-mount wake fired so the agent re-issues the now-approved mount.
    expect(client.count("approveComponent")).toBe(1);
    const wake = client.last("emitEvent");
    expect((wake?.params as { event: { kind: string; text: string } }).event.kind).toBe(
      "learner_message",
    );
    expect((wake?.params as { event: { text: string } }).event.text).toContain("viz@1.0.0");
  } finally {
    setup.renderer.destroy();
  }
});

// ── P1-5: the explain-back self-grade producer ───────────────────────────────────────────────────────

const DEFERRED_ROW = {
  version: 1 as const,
  id: 7,
  item: "i1",
  session: "s1",
  response: "It captures the variables you use inside it.",
  deferredMs: 1000,
  notes: {
    rationale: "Close — say it captures the surrounding environment, not the variables by value.",
    misconceptions: ["capture_by_value"],
    provenance: { sessionId: "s1", tainted: false },
  },
};

const ITEM = {
  version: 1,
  id: "i1",
  graderType: "judged",
  prompt: "Explain what a closure captures.",
  body: { format: "explain_back", judgeRubric: "captures lexical environment" },
  hints: [
    { level: 1, text: "h1" },
    { level: 2, text: "h2" },
    { level: 3, text: "h3" },
  ],
  conceptLinks: ["c1"],
  state: "review",
};

test("mountDeferredExplainBacks mounts an explain-back for a below-floor verdict (P1-5 golden)", async () => {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([
    { method: "judgeDeferred", reply: { ok: [DEFERRED_ROW] } },
    { method: "itemState", reply: { ok: ITEM } },
  ]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    const n = await driver.mountDeferredExplainBacks();
    await setup.renderOnce();
    expect(n).toBe(1);
    const f = setup.captureCharFrame();
    expect(f).toContain("Explain what a closure captures."); // the Item's prompt was resolved + shown
    expect(f).toContain("judge:"); // the judge's rationale is shown beside the self-grade
    expect(f).toContain("[1]"); // both self-grade buttons present
    expect(f).toContain("[2]");
    expect(driver.active()).toBeDefined(); // the self-grade card is the Tab target
    expect(f).toMatchSnapshot();
  } finally {
    setup.renderer.destroy();
  }
});

test("a notes-less deferred row (the judge's own queue) is NOT mounted (P1-5)", async () => {
  const setup = await setupRenderer(80, 20);
  const noNotes = { ...DEFERRED_ROW, notes: undefined };
  const client = new ScriptedClient([{ method: "judgeDeferred", reply: { ok: [noNotes] } }]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    const n = await driver.mountDeferredExplainBacks();
    expect(n).toBe(0); // not yet judged → still the judge's, not the learner's to self-grade
    expect(client.count("itemState")).toBe(0); // never even resolves the prompt for a non-deferred row
  } finally {
    setup.renderer.destroy();
  }
});

test("a re-poll never stacks a second card on the same deferred row (P1-5 idempotent)", async () => {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([
    { method: "judgeDeferred", reply: { ok: [DEFERRED_ROW] } },
    { method: "itemState", reply: { ok: ITEM } },
  ]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    expect(await driver.mountDeferredExplainBacks()).toBe(1);
    expect(await driver.mountDeferredExplainBacks()).toBe(0); // same row, already shown → no second card
  } finally {
    setup.renderer.destroy();
  }
});

test("two CONCURRENT producer runs never stack a duplicate card on one row (P1-5 race)", async () => {
  // The host fires mountDeferredExplainBacks fire-and-forget on EVERY mount op, and a single pi turn
  // emits multiple mounts (the widget mount + the prose card), so two runs interleave. The dedup guard
  // is checked, then `await fetchItem` yields — so the claim MUST happen before the yield, or both runs
  // clear the guard and BOTH mount a self-grade card for one verdict (grading one then refuses the
  // duplicate on judgeSelfGrade). Fire both WITHOUT awaiting the first (the real interleave), then await.
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([
    { method: "judgeDeferred", reply: { ok: [DEFERRED_ROW] } },
    { method: "itemState", reply: { ok: ITEM } },
  ]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    const [a, b] = await Promise.all([
      driver.mountDeferredExplainBacks(),
      driver.mountDeferredExplainBacks(),
    ]);
    // Exactly ONE run mounted the card; the other found the row already claimed and mounted nothing.
    expect(a + b).toBe(1);
  } finally {
    setup.renderer.destroy();
  }
});

test("mountDeferredExplainBacks throws loudly on a judgeDeferred error — never swallowed (P1-5)", async () => {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([
    { method: "judgeDeferred", reply: { throws: "socket gone" } },
  ]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    await expect(driver.mountDeferredExplainBacks()).rejects.toThrow("socket gone");
  } finally {
    setup.renderer.destroy();
  }
});

// ── P1-8: the durable cost-meter footer ──────────────────────────────────────────────────────────────

const USAGE = {
  version: 1 as const,
  session: "s1",
  inputTokens: 8000,
  outputTokens: 4500,
  totalTokens: 12500,
  costUsd: 0.04,
};

test("refreshCostMeter reads sessionUsage and pins the cost-meter footer (P1-8 golden)", async () => {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([{ method: "sessionUsage", reply: { ok: USAGE } }]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    await driver.refreshCostMeter();
    await setup.renderOnce();
    const f = setup.captureCharFrame();
    expect(f).toContain("12.5k tok"); // the cumulative tokens, compacted (the read side that was dead)
    expect(f).toContain("$0.04"); // the priced cost cell
    expect(f).toMatchSnapshot();
  } finally {
    setup.renderer.destroy();
  }
});

test("a zero-spend session shows no fabricated $0/0-tok cell (P1-8 honesty)", async () => {
  const setup = await setupRenderer(80, 20);
  const zero = { ...USAGE, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: undefined };
  const client = new ScriptedClient([{ method: "sessionUsage", reply: { ok: zero } }]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    await driver.refreshCostMeter();
    await setup.renderOnce();
    const f = setup.captureCharFrame();
    expect(f).not.toContain("tok"); // no token cell at all for a zero-spend (review) session
    expect(f).not.toContain("$"); // never a fabricated $0
  } finally {
    setup.renderer.destroy();
  }
});

test("refreshCostMeter re-mounts (replaces) the one pinned bar on a re-read, never stacks (P1-8)", async () => {
  const setup = await setupRenderer(80, 20);
  const first = { ...USAGE, totalTokens: 12500, costUsd: 0.04 };
  const second = { ...USAGE, totalTokens: 31000, costUsd: 0.11 };
  let reads = 0;
  const client = new ScriptedClient([
    { method: "sessionUsage", when: () => ++reads === 1, reply: { ok: first } },
    { method: "sessionUsage", reply: { ok: second } },
  ]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    await driver.refreshCostMeter();
    await driver.refreshCostMeter();
    await setup.renderOnce();
    const f = setup.captureCharFrame();
    expect(f).toContain("31.0k tok"); // the latest cumulative
    expect(f).not.toContain("12.5k tok"); // the prior bar was replaced, not stacked
  } finally {
    setup.renderer.destroy();
  }
});

test("refreshCostMeter throws loudly on a sessionUsage error — never swallowed (P1-8)", async () => {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([{ method: "sessionUsage", reply: { throws: "socket gone" } }]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    await expect(driver.refreshCostMeter()).rejects.toThrow("socket gone");
  } finally {
    setup.renderer.destroy();
  }
});

// ── Phase 3c: the pinned plan SPINE driver wire-up ─────────────────────────────────────────────────────
// The review found setSpine had ZERO production callers — the you-are-here rail stayed collapsed at height
// 0 forever in a real `tuitor learn` session. refreshSpine is the missing read side the host fires on a
// syllabus-mutating tool op (live.ts makeLiveOnApplied): read syllabusState and re-stamp the rail. Same
// producer shape (and tests) as refreshCostMeter — read a route over a ScriptedClient, stamp the shell.

const SYLLABUS_STATE = {
  track: "t1",
  entries: [
    { concept: "c-a", label: "Anchor idea", position: 0, status: "done", ratified: true },
    { concept: "c-b", label: "Worked example", position: 1, status: "in_progress", ratified: true },
    {
      concept: "c-c",
      label: "Independent retrieval",
      position: 2,
      status: "untouched",
      ratified: true,
    },
  ],
  current: "c-b",
  done: 1,
  total: 3,
};

test("refreshSpine reads syllabusState and stamps the you-are-here plan rail (3c golden)", async () => {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([{ method: "syllabusState", reply: { ok: SYLLABUS_STATE } }]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    await driver.refreshSpine();
    await setup.renderOnce();
    const f = setup.captureCharFrame();
    expect(f).toContain("plan"); // the rail title (the read side that was dead now drives it)
    expect(f).toContain("Anchor idea"); // the ratified Concept labels render on the rail
    expect(f).toContain("Worked example");
    expect(f).toContain("Independent retrieval");
    // The `track` the producer sent is a placeholder — the daemon route resolves the session's own Track
    // (dispatch.ts: a wrong-guess slug falls back to trackOfSession), the same read the agent's map makes.
    expect(client.last("syllabusState")?.params).toEqual({ track: "live" });
    expect(f).toMatchSnapshot();
  } finally {
    setup.renderer.destroy();
  }
});

test("refreshSpine with no ratified entries collapses the rail (no plan committed yet) (3c)", async () => {
  const setup = await setupRenderer(80, 20);
  // Only an UNRATIFIED proposal — the spine has nothing committed to show, so setSpine collapses it.
  const unratified = {
    track: "t1",
    entries: [
      { concept: "c-x", label: "Proposed only", position: 0, status: "untouched", ratified: false },
    ],
    current: null,
    done: 0,
    total: 0,
  };
  const client = new ScriptedClient([{ method: "syllabusState", reply: { ok: unratified } }]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    shell.mount(markdownPrefab, { text: "lesson body" }, "flow");
    await driver.refreshSpine();
    await setup.renderOnce();
    const f = setup.captureCharFrame();
    expect(f).not.toContain("Proposed only"); // an un-ratified plan never shows on the rail
    expect(f).toContain("lesson body"); // the transcript is unchanged (rail collapsed to zero height)
  } finally {
    setup.renderer.destroy();
  }
});

test("refreshSpine throws loudly on a syllabusState error — never swallowed (3c)", async () => {
  const setup = await setupRenderer(80, 20);
  const client = new ScriptedClient([
    { method: "syllabusState", reply: { throws: "socket gone" } },
  ]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    await expect(driver.refreshSpine()).rejects.toThrow("socket gone");
  } finally {
    setup.renderer.destroy();
  }
});

// ── Phase 3d: prior teaching activities fold to one line on the NEXT teaching mount ──────────────────────
// collapseActivity existed + was unit-tested but had ZERO production callers (closeActivity emits no
// CanvasOp; the audit wrongly deferred this). The correct trigger is the NEXT teaching-activity MOUNT — a
// `mount` CanvasOp the renderer DOES see. These drive the REAL op stream through driver.apply() over a
// Shell and assert the RENDERED frame: the prior step is a one-line "✓ <summary>", the new step is full,
// and chrome (markdown prose) is NEVER folded.

const HINTS3 = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];

const quizMount = (handle: string, item: string, prompt: string): CanvasOp =>
  ({
    type: "mount",
    handle,
    placement: "flow",
    artifact: {
      kind: "prefab",
      name: "quiz",
      props: {
        item,
        activity: "a1",
        prompt,
        context: "lesson",
        hints: HINTS3,
        mode: { format: "mcq", options: ["left", "right"], answerIndex: 0 },
      },
    },
  }) as CanvasOp;

test("a second teaching activity folds the prior one to a one-line summary (3d end-to-end)", async () => {
  const setup = await setupRenderer(90, 26);
  const client = new ScriptedClient([]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    // Activity A mounts full-size (the first step has no predecessor to fold).
    driver.apply(quizMount("q1", "i1", "Which half do we keep when target < mid?"));
    await setup.renderOnce();
    let f = setup.captureCharFrame();
    expect(f).toContain("Which half do we keep when target < mid?");
    expect(f).not.toContain("✓ Which half"); // A is the live widget, not yet a folded summary
    expect(f).toContain("[enter] submit"); // A renders its full affordances

    // Activity B mounts — A folds to a one-line "✓ <A's prompt>" summary, B is full.
    driver.apply(quizMount("q2", "i2", "What is the loop invariant at the top of the loop?"));
    await setup.renderOnce();
    f = setup.captureCharFrame();
    expect(f).toContain("✓ Which half do we keep when target < mid?"); // A is now ONE summary line
    expect(f).toContain("What is the loop invariant at the top of the loop?"); // B is the live widget
    // Exactly ONE full quiz box remains (B) — A collapsed to the summary line, so its bordered widget
    // (with its "quiz" title) is gone. Counting the title proves the prior widget was actually removed,
    // not merely scrolled past.
    expect((f.match(/quiz/g) ?? []).length).toBe(1);
  } finally {
    setup.renderer.destroy();
  }
});

test("markdown PROSE between activities is NEVER folded (3d — chrome stays, only steps fold)", async () => {
  const setup = await setupRenderer(90, 26);
  const client = new ScriptedClient([]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    driver.apply(quizMount("q1", "i1", "First question prompt here"));
    // A markdown exposition card lands between the two activities — it is CHROME, must not fold the quiz
    // and must not itself be folded when the next activity mounts.
    driver.apply({
      type: "mount",
      handle: "md1",
      placement: "flow",
      artifact: {
        kind: "prefab",
        name: "markdown",
        props: { text: "Here is the key idea you must understand before the next question." },
      },
    } as CanvasOp);
    await setup.renderOnce();
    let f = setup.captureCharFrame();
    // The prose did NOT fold the quiz (markdown is not a teaching activity) — the quiz is still full.
    expect(f).toContain("First question prompt here");
    expect(f).toContain("Here is the key idea you must understand");

    // A second teaching activity now folds the QUIZ (the prior teaching step), but the prose stays full.
    driver.apply(quizMount("q2", "i2", "Second question prompt here"));
    await setup.renderOnce();
    f = setup.captureCharFrame();
    expect(f).toContain("✓ First question prompt here"); // the quiz folded
    expect(f).toContain("Here is the key idea you must understand"); // the prose is UNCHANGED, never folded
    expect(f).not.toContain("✓ Here is the key idea"); // chrome never collapses to a summary
    expect(f).toContain("Second question prompt here"); // the new step is live + full
  } finally {
    setup.renderer.destroy();
  }
});

// The MIXED-PLACEMENT fold (the live gap): the agent mounts a lesson's steps with different placements — a
// worked-example to the focus STAGE, the next quiz to FLOW. The fold must bridge both regions; a flow-only
// check left the stage step squatting in the bounded stage while the flow step stacked below it.
test("a focus (stage) activity folds when the next activity mounts in FLOW (mixed-placement 3d)", async () => {
  const setup = await setupRenderer(90, 26);
  const client = new ScriptedClient([]);
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1");
  try {
    // Activity A mounts into the bounded STAGE (placement:"focus"). quizMount returns a flow mount op;
    // narrow it to the mount variant before overriding placement (the CanvasOp union has no shared field).
    const aFocus = quizMount("q1", "i1", "Predict the year-3 amount") as Extract<
      CanvasOp,
      { type: "mount" }
    >;
    driver.apply({ ...aFocus, placement: "focus" });
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Predict the year-3 amount");

    // Activity B mounts in FLOW — A (in the stage) must fold to a one-line summary, not squat in the stage.
    driver.apply(quizMount("q2", "i2", "Which expression gives the balance after 3 years?"));
    await setup.renderOnce();
    const f = setup.captureCharFrame();
    expect(f).toContain("✓ Predict the year-3 amount"); // A folded to one line in the transcript
    expect(f).toContain("Which expression gives the balance after 3 years?"); // B is the live widget
    expect((f.match(/quiz/g) ?? []).length).toBe(1); // A's stage box is gone (folded), only B remains
  } finally {
    setup.renderer.destroy();
  }
});

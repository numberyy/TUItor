import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BoxRenderable } from "@opentui/core";
import { Dispatch, openDb } from "@tuitor/daemon";
import type { CanvasOp, Manifest, Scene } from "@tuitor/schemas";
import { LocalDispatchClient } from "../src/client";
import { type CanvasSource, driveLive, LiveDriver } from "../src/livedriver";
import type { GeneratedComponentModule } from "../src/plugin-host";
import { Shell } from "../src/shell";
import { crashesOnMount, renders } from "./fixtures/components";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

// Live driver tests (live-session loop design §3): a stream of CanvasOps (the daemon's DELIVERY of
// already-journaled mount/patch/unmount/advanceStep results) applied to a createTestRenderer Shell.
// Golden frames prove the artifacts land; the edge tests prove patch/unmount/step target the right
// handle, that out-of-order/missing-handle ops are dropped (never a crash), that a re-mount replaces,
// that an unknown prefab degrades to a Floor, and that a gated Scene round-trips through advanceStep.
// driveLive walks a source to completion / stops cleanly. No real terminal, no socket, no tokens.

const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];

const MARKDOWN = (text: string): CanvasOp => ({
  type: "mount",
  handle: "m1",
  artifact: { kind: "prefab", name: "markdown", props: { text } },
  placement: "flow",
});

const QUIZ_OP: CanvasOp = {
  type: "mount",
  handle: "q1",
  artifact: {
    kind: "prefab",
    name: "quiz",
    props: {
      item: "i1",
      activity: "a1",
      prompt: "Pass a String by value?",
      context: "lesson",
      hints: HINTS,
      mode: { format: "mcq", options: ["copied", "moved"], answerIndex: 1 },
    },
  },
  placement: "flow",
};

const SCENE: Scene = {
  version: 1,
  root: { type: "text", id: "t", spans: [{ text: "base" }] },
  steps: [
    { name: "s0", patch: [{ op: "replace", path: "/root/spans/0/text", value: "step zero" }] },
    { name: "s1", patch: [{ op: "replace", path: "/root/spans/0/text", value: "step one" }] },
  ],
};

async function liveShell(withInput = false): Promise<{
  shell: Shell;
  driver: LiveDriver;
  client: ScriptedClient;
  renderOnce: () => Promise<void>;
  frame: () => string;
  mockInput: Awaited<ReturnType<typeof setupRenderer>>["mockInput"];
  dispose: () => void;
}> {
  const setup = await setupRenderer(64, 18);
  const client = new ScriptedClient();
  // A clock wires the learner-message footer input (the live Shell), needed for the Tab focus cycle.
  const shell = new Shell(setup.renderer, client, {
    mode: "alternate-screen",
    ...(withInput ? { input: { clock: () => 0 } } : {}),
  });
  const driver = new LiveDriver(shell, client, "a1");
  return {
    shell,
    driver,
    client,
    renderOnce: setup.renderOnce,
    frame: setup.captureCharFrame,
    mockInput: setup.mockInput,
    // Dispose the SHELL before the renderer: a setThinking(true) test starts the live thinking ticker,
    // and shell.destroy() stops it — else the interval leaks and later fires against a destroyed renderer.
    dispose: () => {
      shell.destroy();
      setup.renderer.destroy();
    },
  };
}

test("a mount op puts a prefab on the Shell (golden)", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply(MARKDOWN("# Move semantics\n\nOwnership **moves**."));
    await renderOnce();
    const f = frame();
    expect(f).toContain("Move semantics");
    expect(f).toMatchSnapshot();
  } finally {
    dispose();
  }
});

test("setThinking shows a 'thinking…' line that the agent's next mount clears", async () => {
  const { shell, driver, renderOnce, frame, dispose } = await liveShell();
  try {
    shell.setThinking(true);
    await renderOnce();
    expect(frame()).toContain("thinking"); // the learner isn't staring at a blank screen
    driver.apply(MARKDOWN("# Lesson\n\nhere we go")); // the agent responds with a mount
    await renderOnce();
    expect(frame()).not.toContain("thinking"); // …and the line is cleared
  } finally {
    dispose();
  }
});

// PART B (v0.5 LEGIBLE-AGENT-STATE): a `notice` CanvasOp — the daemon pushed it straight to the live
// sink when the agent supervisor gave up (crash loop, non-config cause) — clears the eternal "thinking"
// line and shows the actionable error in-frame, instead of the renderer sitting at "thinking" forever.
test("a notice op clears the thinking line and shows the error in-frame", async () => {
  const { shell, driver, renderOnce, frame, dispose } = await liveShell();
  try {
    shell.setThinking(true);
    await renderOnce();
    expect(frame()).toContain("thinking"); // the wait is showing…
    driver.apply({
      type: "notice",
      level: "error",
      text: "The tutor stopped unexpectedly — run tuitor doctor to check your setup.",
    });
    await renderOnce();
    const f = frame();
    expect(f).not.toContain("thinking"); // …the eternal-thinking line is gone…
    expect(f).toContain("tutor stopped unexpectedly"); // …replaced by the in-frame notice
  } finally {
    dispose();
  }
});

// THINKING-TRACES (progress-UX design §2c): the raw model monologue is FOLDED by default — dev-useful,
// learner-noise. A `trace` CanvasOp (the daemon pushed the model's throttled reasoning straight to the live
// sink) is NOT drawn unless TUITOR_SHOW_REASONING is set; the wire still carries it (the daemon stays
// honest), the renderer just declines to draw it. When the dev opt-in IS set the trace renders DIM under
// the "thinking…" line and is CLEARED when the agent's next mount lands. Mutation-check: drop the `trace`
// case in livedriver apply() and the opt-in reasoning never appears → RED.
test("a trace op is folded by default and shown (then cleared on mount) only under TUITOR_SHOW_REASONING", async () => {
  // Default: the trace is folded — the thinking line is up but the monologue is not drawn.
  {
    const { shell, driver, renderOnce, frame, dispose } = await liveShell();
    try {
      shell.setThinking(true);
      driver.apply({ type: "trace", text: "I should revisit ownership before moves" });
      await renderOnce();
      const f = frame();
      expect(f).toContain("thinking"); // the wait is showing…
      expect(f).not.toContain("revisit ownership"); // …but the raw monologue is folded away by default
    } finally {
      dispose();
    }
  }
  // Opt-in: with TUITOR_SHOW_REASONING set, the trace surfaces under the thinking line and clears on mount.
  const prior = process.env.TUITOR_SHOW_REASONING;
  process.env.TUITOR_SHOW_REASONING = "1";
  const { shell, driver, renderOnce, frame, dispose } = await liveShell();
  try {
    shell.setThinking(true);
    await renderOnce();
    expect(frame()).toContain("thinking"); // the wait is showing…
    driver.apply({ type: "trace", text: "I should revisit ownership before moves" });
    await renderOnce();
    const withTrace = frame();
    expect(withTrace).toContain("thinking"); // …the thinking line is still up…
    expect(withTrace).toContain("revisit ownership"); // …with the live reasoning folded beneath it
    driver.apply(MARKDOWN("# Lesson\n\nhere we go")); // the agent's first mount lands (the lesson appears)
    await renderOnce();
    const after = frame();
    expect(after).not.toContain("thinking"); // the thinking line is gone…
    expect(after).not.toContain("revisit ownership"); // …and so is the reasoning trace beneath it
    expect(after).toContain("Lesson"); // …replaced by the lesson
  } finally {
    dispose();
    if (prior === undefined) delete process.env.TUITOR_SHOW_REASONING;
    else process.env.TUITOR_SHOW_REASONING = prior;
  }
});

// A trace arriving with NO progress tree up (the wait already ended) is dropped — never a leaked orphan
// dim line in the transcript. Mutation-check: drop the `if (!this.progressTree) return` guard in
// showThinkingTrace and the reasoning leaks into the transcript with no tree → RED.
test("a trace op with no thinking line up is dropped (no leaked orphan reasoning line)", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply({ type: "trace", text: "stray reasoning with no wait showing" });
    await renderOnce();
    expect(frame()).not.toContain("stray reasoning"); // nothing rendered — the wait is not on
  } finally {
    dispose();
  }
});

test("a mount/patch sequence on a Scene applies the patch incrementally (golden before/after)", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply({
      type: "mount",
      handle: "sc",
      artifact: { kind: "scene", scene: SCENE },
      placement: "flow",
    });
    await renderOnce();
    expect(frame()).toContain("base");

    driver.apply({
      type: "patch",
      handle: "sc",
      patch: [{ op: "replace", path: "/root/spans/0/text", value: "patched" }],
    });
    await renderOnce();
    const after = frame();
    expect(after).toContain("patched");
    expect(after).not.toContain("base");
    expect(after).toMatchSnapshot();
  } finally {
    dispose();
  }
});

test("a step op folds a Scene to the delivered position WITHOUT a Dispatch round-trip (delivery, not a move)", async () => {
  const { driver, client, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply({
      type: "mount",
      handle: "sc",
      artifact: { kind: "scene", scene: SCENE },
      placement: "flow",
    });
    driver.apply({ type: "step", handle: "sc", step: 1 });
    await renderOnce();
    expect(frame()).toContain("step one");
    // The delivered step is an echo of an advanceStep the daemon already committed — re-routing it
    // would double-apply, so the driver folds locally and calls Dispatch ZERO times.
    expect(client.count("advanceStep")).toBe(0);
  } finally {
    dispose();
  }
});

test("an unmount op removes the mounted artifact", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply(MARKDOWN("ephemeral block"));
    await renderOnce();
    expect(frame()).toContain("ephemeral block");
    driver.apply({ type: "unmount", handle: "m1" });
    await renderOnce();
    expect(frame()).not.toContain("ephemeral block");
  } finally {
    dispose();
  }
});

test("a re-mount of the same handle replaces, never stacks a second", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply(MARKDOWN("first text"));
    await renderOnce();
    driver.apply(MARKDOWN("second text"));
    await renderOnce();
    const f = frame();
    expect(f).toContain("second text");
    expect(f).not.toContain("first text");
  } finally {
    dispose();
  }
});

test("a patch/unmount/step for a handle never mounted is dropped — never a crash (out-of-order delivery)", async () => {
  const { driver, renderOnce, dispose } = await liveShell();
  try {
    expect(() => {
      driver.apply({
        type: "patch",
        handle: "ghost",
        patch: [{ op: "replace", path: "/root/spans/0/text", value: "x" }],
      });
      driver.apply({ type: "unmount", handle: "ghost" });
      driver.apply({ type: "step", handle: "ghost", step: 0 });
    }).not.toThrow();
    await renderOnce();
  } finally {
    dispose();
  }
});

test("a patch targeting a prefab (not a Scene) is dropped — patch only ever applies to a Scene", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply(MARKDOWN("plain prose"));
    await renderOnce();
    expect(() =>
      driver.apply({
        type: "patch",
        handle: "m1",
        patch: [{ op: "replace", path: "/root/spans/0/text", value: "x" }],
      }),
    ).not.toThrow();
    await renderOnce();
    expect(frame()).toContain("plain prose");
  } finally {
    dispose();
  }
});

test("an unknown prefab name degrades to a Floor on the Shell, never a crash", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply({
      type: "mount",
      handle: "x1",
      artifact: { kind: "prefab", name: "does-not-exist", props: {} },
      placement: "flow",
    });
    await renderOnce();
    const f = frame();
    expect(f).toContain("could not render");
    expect(f).toContain("does-not-exist");
  } finally {
    dispose();
  }
});

// A mount whose placement throws at the Shell layer (today `overlay`, render-deferred in v0.1 —
// Shell.place/mountScene/mountComponent reject it, and the registry's own Floor re-uses the failing
// placement) must NOT escape applyMount and crash the live session. apply() catches it, floors the op
// to a visible "could not render" card on `flow` (never the failing placement), and the stream
// continues so later ops still land. Without the guard the throw reaches the driveLive loop, rejects
// `done`, and ends the loop — the whole session dies on one bad placement.
test("a mount with a render-deferred placement floors to a card, never crashing the live session", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply({
      type: "mount",
      handle: "ov1",
      artifact: { kind: "prefab", name: "markdown", props: { text: "should not render here" } },
      placement: "overlay",
    });
    await renderOnce();
    expect(frame()).toContain("could not render");
  } finally {
    dispose();
  }
});

test("driveLive survives a render-deferred placement mount and keeps applying later ops", async () => {
  const { shell, client, renderOnce, frame, dispose } = await liveShell();
  try {
    const source = new QueueSource();
    const handle = driveLive(shell, client, source, "a1");
    source.push({
      type: "mount",
      handle: "ov1",
      artifact: { kind: "prefab", name: "markdown", props: { text: "overlay attempt" } },
      placement: "overlay",
    });
    source.push(MARKDOWN("the lesson after the bad op")); // a later op must still land
    await settle();
    await renderOnce();
    const f = frame();
    expect(f).toContain("could not render"); // the bad op floored, not crashed
    expect(f).toContain("the lesson after the bad op"); // the loop kept going
    source.end();
    await handle.done; // resolves cleanly — the bad op never rejected `done`
  } finally {
    dispose();
  }
});

// A gated walkthrough mount through the driver wires a real SceneGate so a forward gate advance
// round-trips advanceStep — the driver does NOT bypass the gate (pedagogy in protocol). Driven
// against the real daemon so the gate is genuinely enforced server-side, not by a mock.
function gatedScene(): Scene {
  return {
    version: 1,
    root: { type: "text", id: "t", spans: [{ text: "intro" }] },
    steps: [
      { name: "move", patch: [{ op: "replace", path: "/root/spans/0/text", value: "moves" }] },
      { name: "predict", patch: [], gate: { item: "predict-i" } },
      {
        name: "reveal",
        patch: [{ op: "replace", path: "/root/spans/0/text", value: "after move" }],
      },
    ],
  };
}

function seedDaemon(): { dispatch: Dispatch; client: LocalDispatchClient } {
  const dispatch = new Dispatch(openDb(":memory:"));
  let now = 7_000_000;
  const clock = () => (now += 1000);
  const drive = (method: string, params: unknown) =>
    dispatch.handle({
      protocolVersion: 1,
      callId: `seed-${now}`,
      caller: "agent",
      method,
      params,
      context: { nowMs: clock(), session: "live-sess" },
    });
  drive("openTrack", { id: "live-trk", topic: "Rust", session: "live-sess" });
  drive("openSession", { id: "live-sess", track: "live-trk" });
  drive("upsertConcept", {
    id: "c1",
    label: "Move",
    track: "live-trk",
    prereqs: [],
    session: "live-sess",
  });
  drive("openActivity", { id: "live-a1", session: "live-sess", kind: "lesson" });
  drive("propose", {
    proposal: {
      id: "predict-i",
      graderType: "deterministic",
      prompt: "Using `s` after `let t = s;`?",
      body: { format: "mcq", options: ["fine", "use-after-move error"], answerIndex: 1 },
      hints: HINTS,
      artifactRef: { artifact: "prefab", name: "quiz", props: {} },
      conceptLinks: ["c1"],
      activityId: "live-a1",
    },
    session: "live-sess",
  });
  drive("mount", { handle: "sc", artifact: { kind: "scene", scene: gatedScene() } });
  return { dispatch, client: new LocalDispatchClient(dispatch, "live-sess", clock) };
}

test("a gated Scene mounted by the driver enforces its gate through advanceStep (real daemon)", async () => {
  const { dispatch, client } = seedDaemon();
  const setup = await setupRenderer(64, 18);
  try {
    const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
    const driver = new LiveDriver(shell, client, "live-a1");
    driver.apply({
      type: "mount",
      handle: "sc",
      artifact: { kind: "scene", scene: gatedScene() },
      placement: "flow",
    });
    await setup.renderOnce();
    // The driver mapped handle "sc" to a SceneRenderable; reach it to drive the walkthrough.
    const node = shell.transcript.getChildren()[0] as unknown as {
      advanceTo: (i: number) => Promise<void>;
      step: number;
    };
    await node.advanceTo(1); // onto the gate step — permitted
    await settle();
    await node.advanceTo(2); // PAST the unattempted gate — Refused server-side, step stays at 1
    await settle();
    await setup.renderOnce();
    expect(node.step).toBe(1);
    expect(setup.captureCharFrame()).toContain("use-after-move"); // gate affordance mounted

    // Record the attempt directly (the affordance quiz would submit the same Signal); now it crosses.
    dispatch.handle({
      protocolVersion: 1,
      callId: "att",
      caller: "renderer",
      method: "record",
      params: {
        signal: {
          kind: "attempted",
          item: "predict-i",
          activity: "live-a1",
          response: "use-after-move error",
          outcome: { adapter: "deterministic", correct: true },
          hintsUsed: 0,
          context: "gate",
        },
        session: "live-sess",
      },
      context: { nowMs: 7_900_000, session: "live-sess" },
    });
    await node.advanceTo(2);
    await settle();
    await setup.renderOnce();
    expect(node.step).toBe(2);
    expect(setup.captureCharFrame()).toContain("after move");
  } finally {
    setup.renderer.destroy();
  }
});

// A late-attach snapshot is a sequence of `mount` ops (one per active mount, the daemon's
// subscribeCanvas replay) followed by deltas — the driver applies them identically to live deltas,
// so a renderer attaching mid-session catches up. This mirrors what the daemon pushes on subscribe.
test("a late-attach snapshot (mounts then deltas) rebuilds the Canvas in order", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    // Snapshot: two existing mounts, in mount order.
    driver.apply(MARKDOWN("intro prose"));
    driver.apply({ ...QUIZ_OP });
    // Then a delta arrives.
    driver.apply({ type: "unmount", handle: "m1" });
    await renderOnce();
    const f = frame();
    expect(f).not.toContain("intro prose"); // the unmounted snapshot mount is gone
    expect(f).toContain("Pass a String by value?"); // the quiz from the snapshot stayed
  } finally {
    dispose();
  }
});

// F-STEP (renderer side): a mount op carrying `step` (the daemon's late-attach/warm-resume snapshot
// of a walked Scene) folds the SceneRenderable straight to that step on mount — the renderer restores
// the mid-walkthrough position instead of re-mounting at base. Mutation-check: pass `undefined` for
// restoreStep in livedriver applyMount and this goes RED (the frame shows base "base", not "step one").
test("a mount op carrying a step folds the Scene to that step on mount (F-STEP)", async () => {
  const { driver, renderOnce, frame, dispose } = await liveShell();
  try {
    driver.apply({
      type: "mount",
      handle: "sc",
      artifact: { kind: "scene", scene: SCENE },
      placement: "flow",
      step: 1, // the snapshot says this walkthrough is folded to step 1
    });
    await renderOnce();
    const f = frame();
    expect(f).toContain("step one"); // restored to step 1's text…
    expect(f).not.toContain("base"); // …not the base state
  } finally {
    dispose();
  }
});

// F-FOCUS: the live driver tracks the most-recently-mounted INTERACTIVE artifact as the host's Tab
// target, but does NOT steal focus on mount — the footer input is the default text target so the
// learner can always type to the tutor; the host's Tab hands focus to the widget to answer it. The
// proof: mount a quiz, confirm it is the active() Tab target, focus it (as the host's Tab does), then
// arrow+enter answers it.
test("a mounted interactive prefab is the Tab target and answers once focused (F-FOCUS)", async () => {
  const { shell, driver, client, renderOnce, mockInput, dispose } = await liveShell();
  try {
    driver.apply(QUIZ_OP); // a quiz mount — interactive
    await renderOnce();
    const widget = driver.active();
    expect(widget).toBeDefined(); // it is the Tab target the host cycles to…
    if (widget) shell.focus(widget.id); // …and the host's Tab hands focus to it
    mockInput.pressArrow("down"); // select index 1 ("moved", the answer)
    mockInput.pressEnter(); // submit
    await settle();
    expect(client.count("record")).toBe(1); // the attempt reached Dispatch once the widget had focus
  } finally {
    dispose();
  }
});

// The fix for the "double-click to type" bug: a mounted interactive prefab must NOT auto-steal focus,
// so the footer input stays the default text target. The proof: WITHOUT a focus handoff, arrow+enter
// does not answer the quiz (no record). Mutation-check: re-add a `this.shell.focus(renderable.id)` in
// applyMount and this goes RED (the quiz would grab focus and the keypress would answer it).
test("a mounted interactive prefab does NOT auto-steal focus (footer stays typeable)", async () => {
  const { driver, client, renderOnce, mockInput, dispose } = await liveShell();
  try {
    driver.apply(QUIZ_OP); // interactive, but the driver must not focus it on mount
    await renderOnce();
    mockInput.pressArrow("down"); // no focus handoff → reaches nothing
    mockInput.pressEnter();
    await settle();
    expect(client.count("record")).toBe(0); // the footer/default kept focus; the quiz was not answered
  } finally {
    dispose();
  }
});

// A passive prefab (markdown) is NOT focused by the driver — it has no key handling, and focusing it
// would steal focus from a live widget. (Guards the mutation that just focuses every mount.)
test("a passive prefab is not the focus target (markdown takes no keys)", async () => {
  const { driver, client, renderOnce, mockInput, dispose } = await liveShell();
  try {
    driver.apply(MARKDOWN("plain prose"));
    await renderOnce();
    mockInput.pressEnter();
    await settle();
    expect(client.calls).toHaveLength(0); // nothing to submit — markdown is passive
  } finally {
    dispose();
  }
});

// F-FOCUS (active handle for the host's Tab cycle): the driver tracks the most-recently-mounted
// interactive artifact and drops it on unmount, so the CLI's Tab key never focuses a dead renderable.
test("the driver exposes the most-recent interactive mount and clears it on unmount (F-FOCUS Tab target)", async () => {
  const { driver, renderOnce, dispose } = await liveShell();
  try {
    driver.apply(MARKDOWN("intro")); // passive → not the active target
    driver.apply(QUIZ_OP); // interactive → becomes the active target
    await renderOnce();
    expect(driver.active()).toBeDefined();
    driver.apply({ type: "unmount", handle: "q1" });
    await renderOnce();
    expect(driver.active()).toBeUndefined(); // dropped on unmount — Tab won't target a dead widget
  } finally {
    dispose();
  }
});

// ── driveLive: the run loop over a source ───────────────────────────────────────────────────

// A queue-backed CanvasSource: resolves the next queued op, or waits for one, or ends (undefined)
// when `end()` is called and the queue drains — the in-memory analogue of the socket feed.
class QueueSource implements CanvasSource {
  private readonly queue: CanvasOp[] = [];
  private waiter?: (op: CanvasOp | undefined) => void;
  private ended = false;
  push(op: CanvasOp): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w(op);
    } else {
      this.queue.push(op);
    }
  }
  end(): void {
    this.ended = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w(undefined);
    }
  }
  next(): Promise<CanvasOp | undefined> {
    const ready = this.queue.shift();
    if (ready !== undefined) return Promise.resolve(ready);
    if (this.ended) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }
}

test("driveLive walks a source to completion, applying each op, and resolves done when the stream ends", async () => {
  const { shell, client, renderOnce, frame, dispose } = await liveShell();
  try {
    const source = new QueueSource();
    const handle = driveLive(shell, client, source, "a1");
    source.push(MARKDOWN("streamed block"));
    await settle();
    await renderOnce();
    expect(frame()).toContain("streamed block");
    source.end();
    await handle.done; // resolves cleanly once the source is exhausted
  } finally {
    dispose();
  }
});

test("driveLive stop() drops out of the loop and resolves done", async () => {
  const { shell, client, dispose } = await liveShell();
  try {
    const source = new QueueSource();
    const handle = driveLive(shell, client, source, "a1");
    handle.stop();
    await handle.done; // stop resolves done without waiting for more ops
  } finally {
    dispose();
  }
});

test("driveLive rejects done when the source errors — never swallowed", async () => {
  const { shell, client, dispose } = await liveShell();
  try {
    const failing: CanvasSource = {
      next: () => Promise.reject(new Error("source blew up")),
    };
    const handle = driveLive(shell, client, failing, "a1");
    await expect(handle.done).rejects.toThrow("source blew up");
  } finally {
    dispose();
  }
});

// ── M5: the live T3 path (generated_component → PluginHost mount + crash→Digest) ─────────────────────

function componentManifest(over: Partial<Manifest> = {}): Manifest {
  return {
    manifestVersion: 1,
    name: "viz",
    version: "1.0.0",
    description: "A small generated widget that would have shown a card.",
    propsSchema: { type: "object", properties: {}, required: [] },
    events: [{ name: "ready", payloadSchema: { type: "object" } }],
    capabilities: ["none"],
    provenance: { sessionId: "s", tainted: false },
    ...over,
  };
}

function componentOp(): Extract<CanvasOp, { type: "mount" }> {
  return {
    type: "mount",
    handle: "gc1",
    artifact: {
      kind: "generated_component",
      name: "viz",
      version: "1.0.0",
      source: "<fixture>",
      manifest: componentManifest(),
    },
    placement: "flow",
  };
}

// A driver wired with the component seam (M2/M5): the load returns a fixture module; admit defaults on
// (the driver runs the bless gates + recordAdmission). The clock is fixed so a component_crash event is
// deterministic.
async function componentShell(
  factory: GeneratedComponentModule["component"],
  admit = false,
): Promise<{
  driver: LiveDriver;
  client: ScriptedClient;
  renderOnce: () => Promise<void>;
  frame: () => string;
  dispose: () => void;
}> {
  const setup = await setupRenderer(64, 18);
  const client = new ScriptedClient();
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(
    shell,
    client,
    "a1",
    { load: async () => ({ component: factory }), admit },
    () => 42,
  );
  return {
    driver,
    client,
    renderOnce: setup.renderOnce,
    frame: setup.captureCharFrame,
    dispose: () => setup.renderer.destroy(),
  };
}

// M5: a CLEAN generated_component op is loaded + supervised through the PluginHost (not floored), and a
// successful mount records the reuse counter. Mutation-check: remove the generated_component branch in
// applyMount (fall through to resolveArtifact) and the frame shows "could not render" (the Floor), not
// the component's own card → RED.
test("a generated_component op mounts through the PluginHost, not the Floor (M5)", async () => {
  const { driver, client, renderOnce, frame, dispose } = await componentShell(renders);
  try {
    driver.apply(componentOp());
    await settle();
    await renderOnce();
    const f = frame();
    // The component's own card rendered — not the registry Floor ("could not render an artifact").
    expect(f).toContain("rendered:");
    expect(f).not.toContain("could not render");
    // A clean mount records the reuse counter (recordComponentMount).
    expect(client.calls.some((c) => c.method === "recordComponentMount")).toBe(true);
  } finally {
    dispose();
  }
});

// Props round-trip (adversarial-review finding): the generateComponent description teaches components
// to read host.props, but the artifact's props never reached the PluginHost — every live component got
// frozen {}. The mount artifact's `props` must arrive as host.props. Mutation-check: drop the `props:`
// threading in applyComponentMount (or Shell.mountGeneratedComponent) and host.props is {} → RED.
test("a generated_component op's props arrive as the component's host.props", async () => {
  const propsReader: GeneratedComponentModule["component"] = ({ ctx, container, props }) => {
    const p = props as { label?: string };
    container.add(
      new BoxRenderable(ctx, {
        id: "props-card",
        border: true,
        width: "100%",
        title: `got:${p.label ?? "NOTHING"}`,
      }),
    );
  };
  const { driver, renderOnce, frame, dispose } = await componentShell(propsReader);
  try {
    const op = componentOp();
    if (op.artifact.kind !== "generated_component") throw new Error("expected gc artifact");
    driver.apply({ ...op, artifact: { ...op.artifact, props: { label: "FROM-THE-MOUNT" } } });
    await settle();
    await renderOnce();
    expect(frame()).toContain("got:FROM-THE-MOUNT");
  } finally {
    dispose();
  }
});

// M5: a CRASHING generated_component is floored by the PluginHost AND a component_crash event is emitted
// (so the traceback reaches the agent's next Digest), plus a recordComponentCrash. Mutation-check: drop
// the `report` wiring in applyComponentMount and no component_crash emitEvent fires → RED.
test("a crashing generated_component floors and emits a component_crash event (M5)", async () => {
  const { driver, client, renderOnce, frame, dispose } = await componentShell(crashesOnMount);
  try {
    driver.apply(componentOp());
    await settle();
    await renderOnce();
    // The Floor (from manifest.description) is on screen; the traceback never reaches the learner.
    const f = frame();
    expect(f).toContain("would have shown a card");
    expect(f).not.toContain("deliberate mount-time failure");
    // A component_crash event was emitted through Dispatch (the traceback rides to the agent's Digest).
    const crash = client.calls.find(
      (c) =>
        c.method === "emitEvent" &&
        (c.params.event as { kind?: string } | undefined)?.kind === "component_crash",
    );
    expect(crash).toBeDefined();
    const event = crash?.params.event as {
      name: string;
      phase: string;
      traceback: string;
      atMs: number;
    };
    expect(event.name).toBe("viz");
    expect(event.phase).toBe("mount");
    expect(event.traceback).toContain("deliberate mount-time failure");
    expect(event.atMs).toBe(42);
    // The library crash counter is bumped too (recordComponentCrash), driving demotion of a blessed one.
    expect(client.calls.some((c) => c.method === "recordComponentCrash")).toBe(true);
    // A crashed component never records a reuse mount.
    expect(client.calls.some((c) => c.method === "recordComponentMount")).toBe(false);
  } finally {
    dispose();
  }
});

// M5 E2E (the REAL loader): the prior M5 test injects `load: async () => ({ component: factory })` — a
// stub that proves ROUTING but not that the live loader resolves the component's bare imports. The live
// path (live.ts) writes the source to a temp .tsx and dynamic-imports the file URL so `import {
// BoxRenderable } from "@opentui/core"` resolves against the workspace node_modules; a data:-URL module
// CANNOT resolve that bare specifier and threw "Cannot find module", flooring EVERY real component. This
// test drives a generated_component op whose SOURCE STRING imports @opentui/core (modeled on the fixture
// `renders`) through driver.apply with the SAME temp-file loader the live.ts fix uses (rooted at
// import.meta.dir = packages/renderer/test, which resolves @opentui/core), and asserts the component's
// own text renders — no Floor. Mutation-check: swap the loader back to the data: URL form
// (`import(\`data:text/tsx;charset=utf-8,${encodeURIComponent(source)}\`)`) and the load throws on the
// @opentui/core import → PluginHost floors to "(component unavailable)", no recordComponentMount → RED.
test("a generated_component renders through the REAL loader (resolves @opentui/core), not the Floor (M5 e2e)", async () => {
  const SRC = [
    'import { BoxRenderable, TextRenderable, fg } from "@opentui/core";',
    "export const component = ({ ctx, container, props }) => {",
    '  const card = new BoxRenderable(ctx, { id: "e2e-card", border: true, width: "100%", flexDirection: "column" });',
    '  card.add(new TextRenderable(ctx, { content: { chunks: [fg("#d4d4d4")("E2E-RENDERED-" + String(props.label ?? ""))] } }));',
    "  container.add(card);",
    "};",
  ].join("\n");
  // The live loader, byte-for-byte as live.ts builds it (temp .tsx under import.meta.dir → file-URL
  // import → rmSync finally). Inlined rather than imported because live.ts builds it inside driveLive's
  // caller (not exported) and the renderer package must not depend on the cli package; this verifies the
  // equivalent loader on the real import() path, which is exactly what Break 1 was about.
  const realLoad = async (source: string) => {
    const dir = mkdtempSync(join(import.meta.dir, ".tuitor-comp-"));
    const file = join(dir, "component.tsx");
    writeFileSync(file, source);
    try {
      return await import(pathToFileURL(file).href);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  };
  const setup = await setupRenderer(64, 18);
  const client = new ScriptedClient();
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  const driver = new LiveDriver(shell, client, "a1", { load: realLoad, admit: false }, () => 42);
  try {
    driver.apply({
      type: "mount",
      handle: "gc1",
      artifact: {
        kind: "generated_component",
        name: "viz",
        version: "1.0.0",
        source: SRC,
        manifest: componentManifest(),
      },
      placement: "flow",
    });
    // The REAL import() is a macrotask (filesystem read + .tsx compile), not resolved by settle()'s
    // microtask flush like the stubbed M5 load is — so wait on the observable mount completion (the
    // driver's recordComponentMount call, or a floor) before asserting. Bounded; resolves in ~1 frame.
    for (let i = 0; i < 200 && client.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await setup.renderOnce();
    const f = setup.captureCharFrame();
    // The component's OWN text rendered through the real loader — bare-import resolution worked.
    expect(f).toContain("E2E-RENDERED-");
    // None of the floors: the registry floor, the PluginHost floor, nor a generic render error.
    expect(f).not.toContain("could not render");
    expect(f).not.toContain("component unavailable");
    expect(f).not.toContain("cannot mount a generated_component");
    // A clean mount records the reuse counter; a floored one never would (proves it did NOT floor).
    expect(client.calls.some((c) => c.method === "recordComponentMount")).toBe(true);
  } finally {
    setup.renderer.destroy();
  }
});

// M2 (live half): with admit on, the driver runs the bless admission gates against the mounted component
// and submits the verdict via recordAdmission, so `tuitor bless` can later verify it without a renderer.
test("the live driver runs admission and submits the verdict via recordAdmission (M2)", async () => {
  const { driver, client, renderOnce, dispose } = await componentShell(renders, true);
  try {
    driver.apply(componentOp());
    await settle();
    await renderOnce();
    await settle();
    const admission = client.calls.find((c) => c.method === "recordAdmission");
    expect(admission).toBeDefined();
    expect((admission?.params.result as { passed: boolean }).passed).toBe(true);
  } finally {
    dispose();
  }
});

// m2: the PluginHost's per-frame supervision callback is released when the component is unmounted —
// no orphaned tick against a destroyed pane. Proven by observable behavior: a frame-ticking fixture
// increments a counter each supervised frame; after unmount, further frames must NOT advance it (the
// callback was released). Mutation-check: drop the releaseComponentHost call in Shell.unmount and the
// tick keeps firing after unmount (the counter advances) → RED.
test("unmounting a generated_component releases its PluginHost frame callback (m2)", async () => {
  const setup = await setupRenderer(64, 18);
  const client = new ScriptedClient();
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  let ticks = 0;
  const ticking: GeneratedComponentModule["component"] = ({ ctx, container, onFrame }) => {
    container.add(new BoxRenderable(ctx, { id: "tick", border: true }));
    onFrame(() => {
      ticks += 1;
    });
  };
  const { host } = await shell.mountGeneratedComponent(
    { name: "viz", version: "1.0.0", source: "<fixture>", manifest: componentManifest() },
    "flow",
    { handle: "gc1", report: () => {}, sink: () => {}, load: async () => ({ component: ticking }) },
  );
  await setup.renderOnce();
  await setup.renderOnce();
  expect(host.isFloored()).toBe(false);
  const tickedWhileMounted = ticks;
  expect(tickedWhileMounted).toBeGreaterThan(0); // the supervised frame callback fired while mounted
  // Unmount through the Shell — the host's frame callback must be released (m2).
  shell.unmount(host.root.id);
  await setup.renderOnce();
  await setup.renderOnce();
  // No further ticks: the orphaned-callback bug would keep incrementing here.
  expect(ticks).toBe(tickedWhileMounted);
  setup.renderer.destroy();
});

// G10/G11 — the explicit-continue wake. An exploratory prefab (manipulable-param / animation-transport)
// has no answer to grade, so no quiz_answered wake fires; the learner advances by an explicit [enter].
// The live driver wires onContinue for every interactive mount (it owns the daemon handle + the client
// clock the event needs), and the prefab calls it on the learner's continue. This proves the wake is
// emitted, carries the op's handle + the driver clock, and fires once.
const MANIP_OP: CanvasOp = {
  type: "mount",
  handle: "mp1",
  artifact: {
    kind: "prefab",
    name: "manipulable-param",
    props: {
      version: 1,
      scene: { version: 1, root: { type: "text", id: "t", spans: [{ text: "y=x" }] } },
      params: [{ id: "k", label: "slope", min: 1, max: 3, step: 1, value: 1 }],
      bindings: [],
    },
  },
  placement: "flow",
};

test("an exploratory widget's explicit [enter] emits a widget_continue wake with its handle", async () => {
  const setup = await setupRenderer(64, 18);
  const client = new ScriptedClient();
  const shell = new Shell(setup.renderer, client, { mode: "alternate-screen" });
  let now = 0;
  const driver = new LiveDriver(shell, client, "a1", undefined, () => (now += 1000));
  try {
    driver.apply(MANIP_OP);
    await setup.renderOnce();
    const widget = driver.active();
    expect(widget).toBeDefined();
    widget?.onKeyDown?.({ name: "return", ctrl: false, meta: false, shift: false } as never);
    widget?.onKeyDown?.({ name: "return", ctrl: false, meta: false, shift: false } as never); // repeat is a no-op
    await settle();
    const continues = client.calls.filter(
      (c) =>
        c.method === "emitEvent" &&
        (c.params.event as { kind?: string })?.kind === "widget_continue",
    );
    expect(continues).toHaveLength(1);
    const event = continues[0]?.params.event as { handle: string; atMs: number };
    expect(event.handle).toBe("mp1"); // the daemon mount handle, not the renderable id
    expect(event.atMs).toBe(1000); // stamped from the driver clock
  } finally {
    shell.destroy();
    setup.renderer.destroy();
  }
});

// The felt-stuck forward affordance, end-to-end through the driver: a GRADED widget driven to its done
// state fires onComplete → the shell surfaces the "[n] next part →" hint by the input; pressing [n] in the
// done state emits a widget_continue (the EXISTING wake — no new daemon event); and the next mount (a fresh,
// un-attempted activity) resets the hint so [n] never lingers onto it.
test("a graded widget driven to done raises the shell [n] hint, [n] reuses widget_continue, the next mount clears it", async () => {
  const setup = await setupRenderer(64, 18);
  const client = new ScriptedClient();
  // Input-bearing Shell so the message-bar hint actually renders (it is a no-op without an input).
  const shell = new Shell(setup.renderer, client, {
    mode: "alternate-screen",
    input: { clock: () => 0 },
  });
  let now = 0;
  const driver = new LiveDriver(shell, client, "a1", undefined, () => (now += 1000));
  // Spy the edge so we can assert it fires ONCE on the real terminal transition (not per-frame), and is
  // reset by the next mount — the message-bar hint itself is driven only by this edge.
  const calls: boolean[] = [];
  const realSet = shell.setNextPartHint.bind(shell);
  shell.setNextPartHint = (on: boolean) => {
    calls.push(on);
    realSet(on);
  };
  try {
    // No complete activity yet → the message-bar hint (distinctively "next part →") is absent.
    driver.apply(QUIZ_OP);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("next part →");
    // Submit the MCQ (records an attempt) → onComplete fires the edge ONCE → the shell raises the hint.
    const quiz = driver.active();
    expect(quiz).toBeDefined();
    quiz?.onKeyDown?.({ name: "return", ctrl: false, meta: false, shift: false } as never);
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("next part →"); // the hint beside the input
    expect(calls.filter((on) => on === true)).toHaveLength(1); // edge fired once, not per-frame
    // [n] in the done state advances via the EXISTING wake: a widget_continue with the quiz's mount handle.
    quiz?.onKeyDown?.({ name: "n", ctrl: false, meta: false, shift: false } as never);
    await settle();
    const continues = client.calls.filter(
      (c) =>
        c.method === "emitEvent" &&
        (c.params.event as { kind?: string })?.kind === "widget_continue",
    );
    expect(continues).toHaveLength(1);
    expect((continues[0]?.params.event as { handle: string }).handle).toBe("q1");
    // The agent mounts the next (fresh, un-attempted) activity → the hint resets, never lingering onto it.
    driver.apply(MARKDOWN("# the following idea\n\non we go"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("next part →");
  } finally {
    shell.destroy();
    setup.renderer.destroy();
  }
});

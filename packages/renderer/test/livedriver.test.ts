import { expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import type { CanvasOp, Scene } from "@tuitor/schemas";
import { LocalDispatchClient } from "../src/client";
import { type CanvasSource, driveLive, LiveDriver } from "../src/livedriver";
import { Shell } from "../src/shell";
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
    dispose: () => setup.renderer.destroy(),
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

// F-FOCUS: the live driver focuses the most-recently-mounted INTERACTIVE artifact, so a keyboard
// learner can answer a quiz WITHOUT a manual focus / mouse click (opentui 0.4.1 autofocuses on
// mouse-click only). The proof: mount a quiz through the driver, send arrow+enter through the
// renderer's keyInput (which routes to the FOCUSED renderable — never manually focused here), and
// assert the attempt Signal fired. Mutation-check: drop the `this.shell.focus(renderable.id)` in
// applyMount and this goes RED (no widget holds focus, so the keypress reaches nothing → no record).
test("a mounted interactive prefab is focused, so a keypress answers it without a manual focus (F-FOCUS)", async () => {
  const { driver, client, renderOnce, mockInput, dispose } = await liveShell();
  try {
    driver.apply(QUIZ_OP); // a quiz mount — interactive
    await renderOnce();
    // NO manual .focus() — the driver must have focused the quiz. Drive the renderer's real key path.
    mockInput.pressArrow("down"); // select index 1 ("moved", the answer)
    mockInput.pressEnter(); // submit
    await settle();
    expect(client.count("record")).toBe(1); // the attempt reached Dispatch — the quiz had focus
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

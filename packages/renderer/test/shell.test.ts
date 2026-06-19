import { expect, test } from "bun:test";
import { join } from "node:path";
import { ManualClock } from "@opentui/core/testing";
import { type JournalEntry, playback } from "@tuitor/daemon";
import { PASTE_HEURISTIC_CHARS } from "@tuitor/schemas";
import { drivePlayback } from "../src/playback";
import { markdownPrefab } from "../src/prefabs/markdown";
import { quizPrefab } from "../src/prefabs/quiz";
import { statusBarPrefab } from "../src/prefabs/statusbar";
import { Shell, type ShellTicker } from "../src/shell";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

// Shell tests: the transcript floor + pinned footer in both screen modes, placement
// routing, and the playback driver feeding the shell with zero daemon.

test("split-footer is the default screen mode", async () => {
  const { renderer } = await setupRenderer(40, 12);
  try {
    new Shell(renderer, new ScriptedClient());
    expect(renderer.screenMode).toBe("split-footer");
  } finally {
    renderer.destroy();
  }
});

test("the alternate-screen fallback is one config flag away", async () => {
  const { renderer } = await setupRenderer(40, 12);
  try {
    new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    expect(renderer.screenMode).toBe("alternate-screen");
  } finally {
    renderer.destroy();
  }
});

test("flow Artifacts land in the transcript, pinned in the footer", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 14);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      footerHeight: 1,
    });
    shell.mount(markdownPrefab, { text: "Hello from the transcript." }, "flow");
    shell.mount(
      statusBarPrefab,
      { mastery: [{ concept: "move", mastery: 0.9 }], reviewDebt: 3 },
      "pinned",
    );
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("Hello from the transcript.");
    expect(frame).toContain("due 3");
  } finally {
    renderer.destroy();
  }
});

test("a second pinned Artifact replaces the first (one status bar at a time)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 14);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    shell.mount(statusBarPrefab, { mastery: [], reviewDebt: 1 }, "pinned");
    shell.mount(statusBarPrefab, { mastery: [], reviewDebt: 9 }, "pinned");
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("due 9");
    expect(frame).not.toContain("due 1");
  } finally {
    renderer.destroy();
  }
});

test("overlay is render-deferred — mounting one refuses plainly (focus now takes over, v0.3)", async () => {
  const { renderer } = await setupRenderer(40, 12);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    expect(() => shell.mount(markdownPrefab, { text: "x" }, "overlay")).toThrow("render-deferred");
    // `focus` is the v0.3 full-terminal takeover (shell-focus.test.ts) — it no longer throws.
    expect(() => shell.mount(markdownPrefab, { text: "x" }, "focus")).not.toThrow();
  } finally {
    renderer.destroy();
  }
});

test("an unknown placement fails the schema parse before it renders", async () => {
  const { renderer } = await setupRenderer(40, 12);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    // @ts-expect-error: deliberately malformed placement at the seam
    expect(() => shell.mount(markdownPrefab, { text: "x" }, "sideways")).toThrow();
  } finally {
    renderer.destroy();
  }
});

// --- Phase 3c: the pinned plan SPINE (the you-are-here rail on TOP) -------------------------

const SYLLABUS_ENTRIES = [
  { concept: "c-a", label: "Anchor idea", position: 0, status: "done", ratified: true },
  { concept: "c-b", label: "Worked example", position: 1, status: "in_progress", ratified: true },
  {
    concept: "c-c",
    label: "Independent retrieval",
    position: 2,
    status: "untouched",
    ratified: true,
  },
] as const;

test("setSpine renders the ratified plan with the you-are-here marker on top", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(70, 20);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    shell.mount(markdownPrefab, { text: "lesson body" }, "flow");
    shell.setSpine([...SYLLABUS_ENTRIES], "c-b");
    await renderOnce();
    const frame = captureCharFrame();
    // The plan checklist (the Syllabus as progress) and the moving marker are both shown.
    expect(frame).toContain("plan");
    expect(frame).toContain("Anchor idea");
    expect(frame).toContain("Worked example");
    expect(frame).toContain("Independent retrieval");
    // The transcript body still renders below the spine — the spine does not displace it.
    expect(frame).toContain("lesson body");
  } finally {
    renderer.destroy();
  }
});

test("setSpine with no ratified entries leaves the spine empty (unchanged layout)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(70, 16);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    shell.mount(markdownPrefab, { text: "lesson body" }, "flow");
    // Only an UNRATIFIED entry — the spine has nothing committed to show yet.
    shell.setSpine(
      [{ concept: "c-x", label: "Proposed", position: 0, status: "untouched", ratified: false }],
      null,
    );
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).not.toContain("Proposed");
    expect(frame).toContain("lesson body");
  } finally {
    renderer.destroy();
  }
});

test("a later setSpine re-stamps the spine in place (the marker moves, no duplicate plan)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(70, 20);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    shell.setSpine([...SYLLABUS_ENTRIES], "c-a");
    await renderOnce();
    shell.setSpine(
      [
        { concept: "c-a", label: "Anchor idea", position: 0, status: "done", ratified: true },
        { concept: "c-b", label: "Worked example", position: 1, status: "done", ratified: true },
        {
          concept: "c-c",
          label: "Independent retrieval",
          position: 2,
          status: "in_progress",
          ratified: true,
        },
      ],
      "c-c",
    );
    await renderOnce();
    const frame = captureCharFrame();
    // The you-are-here marker (◉) appears exactly ONCE — the spine was re-stamped in place, not stacked
    // into two maps — and the final-state rows are present.
    expect(frame.match(/◉/g)?.length).toBe(1);
    expect(frame).toContain("Independent retrieval");
  } finally {
    renderer.destroy();
  }
});

// --- Phase 3b: the active activity is bounded (clamped, scrolls within) ----------------------

test("a tall focus activity is bounded to the stage — it does not fill the whole screen", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 24);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      input: { clock: () => 0 },
    });
    // A very tall activity (60 paragraphs) mounted on the stage.
    const tall = Array.from({ length: 60 }, (_, i) => `line-${i}`).join("\n\n");
    shell.mount(markdownPrefab, { text: tall }, "focus");
    await renderOnce();
    const frame = captureCharFrame();
    // The stage is clamped to ≈13 of the 24 rows and scrolls within, so the TOP of the activity shows…
    expect(frame).toContain("line-0");
    // …but the far end is scrolled off (a full-height takeover would have shown far more) AND the
    // always-visible input survives below the bounded stage — the Phase 3a/3b guarantee.
    expect(frame).not.toContain("line-59");
    expect(frame).toContain("message your tutor");
  } finally {
    renderer.destroy();
  }
});

// --- Phase 3d: completed activities collapse to a one-line summary ---------------------------

test("collapseActivity replaces a finished flow widget with a one-line summary", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(70, 18);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    // A finished exercise (a quiz — unique-id widget) followed by the next step.
    const first = shell.mount(
      quizPrefab,
      {
        item: "q1",
        activity: "a1",
        prompt: "WIDGET-PROMPT-BODY",
        context: "lesson",
        hints: [],
        mode: { format: "mcq", options: ["alpha", "bravo"], answerIndex: 0 },
      },
      "flow",
    );
    shell.mount(markdownPrefab, { text: "NEXT-STEP-BODY" }, "flow");
    await renderOnce();
    expect(captureCharFrame()).toContain("WIDGET-PROMPT-BODY");

    // The prior step finishes — collapse it to a one-line summary in place.
    const collapsed = shell.collapseActivity(first.id, "Anchor idea — done");
    await renderOnce();
    const frame = captureCharFrame();
    expect(collapsed).toBe(true);
    expect(frame).not.toContain("WIDGET-PROMPT-BODY"); // the full widget is gone…
    expect(frame).toContain("Anchor idea — done"); // …replaced by the compact summary line
    expect(frame).toContain("NEXT-STEP-BODY"); // the later step is untouched
  } finally {
    renderer.destroy();
  }
});

test("collapseActivity is a no-op for an unknown handle (already gone)", async () => {
  const { renderer } = await setupRenderer(70, 18);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    expect(shell.collapseActivity("never-mounted", "x")).toBe(false);
  } finally {
    renderer.destroy();
  }
});

// --- the [n] next-part message-bar hint (felt-stuck forward affordance) ---------------------

// setNextPartHint(true) surfaces "[n] next part →" beside the learner-message input ONLY when the active
// activity is complete (the live driver fires the prefab's onComplete edge); setNextPartHint(false) removes
// it. Lazily built/destroyed so a session with no complete activity stays byte-identical to the pre-hint
// layout. Substring assertions + one renderOnce per capture (the established harness posture).
test("setNextPartHint shows '[n] next part' beside the input, and clears it again", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(70, 14);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      input: { clock: () => 0 },
    });
    await renderOnce();
    // Before completion: the input is there, the next-part hint is NOT.
    let frame = captureCharFrame();
    expect(frame).toContain("message your tutor");
    expect(frame).not.toContain("[n] next part");
    // The active activity completes → the hint appears beside the input.
    shell.setNextPartHint(true);
    await renderOnce();
    frame = captureCharFrame();
    expect(frame).toContain("[n] next part");
    expect(frame).toContain("message your tutor"); // the input bar is still there
    // A new activity / a learner message clears it.
    shell.setNextPartHint(false);
    await renderOnce();
    frame = captureCharFrame();
    expect(frame).not.toContain("[n] next part");
    expect(frame).toContain("message your tutor");
  } finally {
    renderer.destroy();
  }
});

// A Shell with NO input (playback/test) has no message bar to annotate — setNextPartHint is a no-op,
// never a throw and never a stray hint row.
test("setNextPartHint is a no-op on a Shell with no input (no message bar to annotate)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(70, 14);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    expect(() => shell.setNextPartHint(true)).not.toThrow();
    await renderOnce();
    expect(captureCharFrame()).not.toContain("[n] next part");
  } finally {
    renderer.destroy();
  }
});

// A learner message (the conversational path) drops the hint — the just-finished activity's affordance must
// not linger onto the new turn. The footer Enter starts the thinking ticker, so a fake ticker is injected
// (no real interval to leak past this test) and the shell is destroyed before the renderer.
test("submitting a learner message clears the next-part hint", async () => {
  const setup = await setupRenderer(70, 14);
  const client = new ScriptedClient([{ method: "emitEvent", reply: { ok: { ingested: true } } }]);
  const shell = new Shell(setup.renderer, client, {
    mode: "alternate-screen",
    input: { clock: () => 0 },
    ticker: fakeTicker().ticker,
  });
  try {
    shell.setNextPartHint(true);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("[n] next part");
    // The learner types to the tutor instead — submitting drops the hint (the conversational path stays).
    shell.input?.focus();
    setup.mockInput.typeText("next please");
    setup.mockInput.pressEnter();
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("[n] next part");
  } finally {
    shell.destroy();
    setup.renderer.destroy();
  }
});

// --- PART A: the thinking line counts elapsed seconds (legible wait) -----------------------

// A controllable ticker: capture the ~1s refresh callback so the test fires it by hand (deterministic,
// no real sleep), and record start/stop so the leak assertion can prove the interval was cleared.
function fakeTicker(): {
  ticker: ShellTicker;
  tick: () => void;
  starts: number;
  stops: number;
  running: () => boolean;
} {
  const state = { fn: undefined as (() => void) | undefined, starts: 0, stops: 0 };
  const handle = {};
  return {
    ticker: {
      start(fn) {
        state.fn = fn;
        state.starts += 1;
        return handle;
      },
      stop() {
        state.fn = undefined;
        state.stops += 1;
      },
    },
    tick: () => state.fn?.(),
    get starts() {
      return state.starts;
    },
    get stops() {
      return state.stops;
    },
    running: () => state.fn !== undefined,
  };
}

// setThinking(true) shows "⋯ tutor is thinking… (Ns)" counting up from an INJECTED clock, so an
// impatient learner sees the ~120-150s first turn is progressing, not hung. The clock + ticker are
// injected so the test drives elapsed time and the refresh deterministically (no real sleep).
// setThinking(false) clears the line AND the ~1s ticker — no leaked interval.
test("the thinking line shows elapsed seconds from an injected clock, ticking up on refresh", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(64, 14);
  let now = 1_000_000;
  const t = fakeTicker();
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      clock: () => now,
      ticker: t.ticker,
    });
    shell.setThinking(true);
    await renderOnce();
    expect(captureCharFrame()).toContain("(0s)"); // freshly set: zero elapsed
    expect(t.running()).toBe(true); // the ~1s ticker is scheduled

    now += 5_000; // five seconds pass on the injected clock
    t.tick(); // the ~1s ticker fires and re-stamps the line from the clock
    await renderOnce();
    expect(captureCharFrame()).toContain("(5s)"); // counted up to the injected 5 seconds

    shell.setThinking(false);
    await renderOnce();
    expect(captureCharFrame()).not.toContain("thinking"); // the line is gone…
    expect(t.running()).toBe(false); // …and the ticker was cleared (no leaked interval)
    expect(t.stops).toBe(1);
  } finally {
    renderer.destroy();
  }
});

// PART A leak guard: Shell.destroy() clears the thinking ticker even when setThinking(false) was never
// called (the host tears the session down mid-think). No interval outlives the renderer.
test("Shell.destroy() clears the thinking ticker (no leaked interval on teardown)", async () => {
  const { renderer, renderOnce } = await setupRenderer(64, 14);
  const t = fakeTicker();
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      ticker: t.ticker,
    });
    shell.setThinking(true); // ticker running
    await renderOnce();
    expect(t.running()).toBe(true);
    shell.destroy(); // teardown WITHOUT setThinking(false) — the ticker must still stop
    expect(t.running()).toBe(false); // the interval was cleared on teardown
    expect(t.stops).toBe(1);
  } finally {
    renderer.destroy();
  }
});

// --- PART B: a notice line clears the thinking line and shows the system message ------------

test("showNotice clears the thinking line and shows an error system line", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(72, 14);
  try {
    // Inject a fake ticker so setThinking(true) starts no REAL interval (this test can't dispose the
    // block-scoped shell in finally; a leaked interval would later fire against a destroyed renderer).
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      ticker: fakeTicker().ticker,
    });
    shell.setThinking(true);
    await renderOnce();
    expect(captureCharFrame()).toContain("thinking");
    shell.showNotice("The tutor stopped unexpectedly — run tuitor doctor.", "error");
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).not.toContain("thinking"); // the eternal-thinking line is gone…
    expect(frame).toContain("tutor stopped unexpectedly"); // …replaced by the actionable notice
  } finally {
    renderer.destroy();
  }
});

// --- THINKING-TRACES: the dim, bounded reasoning trace under the thinking line --------------

// showThinkingTrace renders the model's live reasoning DIM (theme.muted) UNDER the "thinking…" line, and
// only while the thinking line is up. It shares the thinking lifecycle: setThinking(false) clears both the
// line AND the trace, so the dim block never outlives the wait.
test("showThinkingTrace renders the reasoning under the thinking line and is cleared with it", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(72, 14);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      ticker: fakeTicker().ticker, // no real interval to leak past this test (see showNotice above)
    });
    shell.setThinking(true);
    shell.showThinkingTrace("weighing the borrow checker example");
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("thinking"); // the thinking line is up…
    expect(frame).toContain("borrow checker"); // …with the reasoning folded beneath it
    shell.setThinking(false); // the wait ends (the agent's mount lands)
    await renderOnce();
    const after = captureCharFrame();
    expect(after).not.toContain("thinking"); // the line is gone…
    expect(after).not.toContain("borrow checker"); // …and the dim reasoning beneath it is cleared too
  } finally {
    renderer.destroy();
  }
});

// A trace with no thinking line up is dropped — never a leaked orphan dim line in the transcript.
test("showThinkingTrace with no thinking line up renders nothing (no leaked orphan line)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(72, 14);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    shell.showThinkingTrace("reasoning with no wait showing"); // the thinking line is not up
    await renderOnce();
    expect(captureCharFrame()).not.toContain("reasoning with no wait");
  } finally {
    renderer.destroy();
  }
});

// The trace is BOUNDED — only the last few lines, never the whole reasoning dump. A long multi-line trace
// shows its tail; the earliest lines are dropped so the dim block stays a glimpse under the thinking line.
test("showThinkingTrace bounds the reasoning to its last few lines (a glimpse, not the whole dump)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(72, 20);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      ticker: fakeTicker().ticker, // no real interval to leak past this test (see showNotice above)
    });
    shell.setThinking(true);
    shell.showThinkingTrace(
      ["LINE-ALPHA", "LINE-BRAVO", "LINE-CHARLIE", "LINE-DELTA", "LINE-ECHO", "LINE-FOXTROT"].join(
        "\n",
      ),
    );
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("LINE-FOXTROT"); // the tail is shown…
    expect(frame).toContain("LINE-ECHO");
    expect(frame).not.toContain("LINE-ALPHA"); // …the earliest lines are dropped (bounded)
  } finally {
    renderer.destroy();
  }
});

// --- paste-taint is wired into the shell's real input path (Finding 4) --------------------

test("a large bracketed paste through the shell taints the session via Dispatch", async () => {
  const { renderer, mockInput } = await setupRenderer(40, 12);
  try {
    const client = new ScriptedClient();
    new Shell(renderer, client, { mode: "alternate-screen", onPaste: async () => true });
    await mockInput.pasteBracketedText("p".repeat(PASTE_HEURISTIC_CHARS + 5));
    await settle();
    expect(client.count("restrictSession")).toBe(1);
    const cause = client.last("restrictSession")?.params.cause as { origin: string };
    expect(cause.origin).toBe("paste");
  } finally {
    renderer.destroy();
  }
});

test("a declined paste through the shell makes no Dispatch call (untainted stays byte-clean)", async () => {
  const { renderer, mockInput } = await setupRenderer(40, 12);
  try {
    const client = new ScriptedClient();
    new Shell(renderer, client, { mode: "alternate-screen", onPaste: async () => false });
    await mockInput.pasteBracketedText("q".repeat(PASTE_HEURISTIC_CHARS + 5));
    await settle();
    expect(client.count("restrictSession")).toBe(0);
  } finally {
    renderer.destroy();
  }
});

test("a small paste through the shell never prompts (sub-threshold)", async () => {
  const { renderer, mockInput } = await setupRenderer(40, 12);
  try {
    const client = new ScriptedClient();
    let asked = false;
    new Shell(renderer, client, {
      mode: "alternate-screen",
      onPaste: async () => {
        asked = true;
        return true;
      },
    });
    await mockInput.pasteBracketedText("small");
    await settle();
    expect(asked).toBe(false);
    expect(client.count("restrictSession")).toBe(0);
  } finally {
    renderer.destroy();
  }
});

// --- playback feeds the shell (UI iterated with zero daemon, zero tokens) -----------------

const FIXTURE = join(import.meta.dir, "fixtures", "play-sess.json");

test("the playback driver mounts a quiz Prefab from the recorded propose call", async () => {
  const recorded = (await Bun.file(FIXTURE).json()) as JournalEntry[];
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(70, 18);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    const clock = new ManualClock();
    // A minimal host interpretation: a recorded `propose` of an MCQ Item becomes a mounted
    // quiz Prefab in the transcript. This is exactly the UI-iteration loop step 5 calls for.
    const handle = drivePlayback(playback(recorded, 1), clock, (entry) => {
      if (entry.request.method !== "propose") return;
      const proposal = (entry.request.params as { proposal: Record<string, unknown> }).proposal;
      const body = proposal.body as { format: string; options: string[]; answerIndex: number };
      if (body.format !== "mcq") return;
      shell.mount(
        quizPrefab,
        {
          item: proposal.id as string,
          activity: proposal.activityId as string,
          prompt: proposal.prompt as string,
          context: "lesson",
          hints: proposal.hints as never,
          mode: { format: "mcq", options: body.options, answerIndex: body.answerIndex },
        },
        "flow",
      );
    });
    clock.advance(1_000_000);
    await handle.done;
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("pass it to a function by value");
    expect(frame).toContain("It is moved");
  } finally {
    renderer.destroy();
  }
});

import { expect, test } from "bun:test";
import { join } from "node:path";
import { ManualClock } from "@opentui/core/testing";
import { type JournalEntry, playback } from "@tuitor/daemon";
import { PASTE_HEURISTIC_CHARS } from "@tuitor/schemas";
import { drivePlayback } from "../src/playback";
import { markdownPrefab } from "../src/prefabs/markdown";
import { quizPrefab } from "../src/prefabs/quiz";
import { statusBarPrefab } from "../src/prefabs/statusbar";
import { Shell } from "../src/shell";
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

// --- paste-taint is wired into the shell's real input path (Finding 4) --------------------

test("a large bracketed paste through the shell taints the session via Dispatch", async () => {
  const { renderer, mockInput } = await setupRenderer(40, 12);
  try {
    const client = new ScriptedClient();
    new Shell(renderer, client, { mode: "alternate-screen", onPaste: async () => true });
    await mockInput.pasteBracketedText("p".repeat(PASTE_HEURISTIC_CHARS + 5));
    await settle();
    expect(client.count("taintSession")).toBe(1);
    const cause = client.last("taintSession")?.params.cause as { origin: string };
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
    expect(client.count("taintSession")).toBe(0);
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
    expect(client.count("taintSession")).toBe(0);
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

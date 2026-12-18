import { expect, test } from "bun:test";
import { BoxRenderable, TextRenderable } from "@opentui/core";
import { markdownPrefab } from "../src/prefabs/markdown";
import { Shell } from "../src/shell";
import { ScriptedClient, setupRenderer } from "./helpers";

// The lesson-layout regression suite (live dogfood: "it looks terrible", "why is it taking up so
// much space"). On a real terminal the old layout stranded a small active card between two ~10-row
// voids: the transcript was top-aligned (narration at the very top, free space below it) and the
// stage always reserved its full viewport-fraction clamp (free space below the card). These tests
// lock the fixed posture: the column reads BOTTOM-UP like a chat — narration, folded prior steps,
// the active card, and the input form ONE connected block at the bottom; the stage hugs its
// activity's real height; and a young session's free space collects in ONE place, under the panel
// on top, where the growing lesson fills it.
//
// Layout assertions read row indexes out of captureCharFrame (geometry is the point here), plus one
// whole-frame golden snapshot of the composed lesson. Two renderOnce passes before each capture:
// the stage opens at its clamp on the mount frame and fits to the activity's measured height on the
// next layout pass (the onSizeChange wire in mountFocus).

// A 3-row panel (2 border rows + 3 rows = 5), standing in for the skill map.
function panel(renderer: ConstructorParameters<typeof BoxRenderable>[0]): BoxRenderable {
  const box = new BoxRenderable(renderer, { border: true, title: "map", flexDirection: "column" });
  for (const row of ["Anchor idea", "Worked example", "Retrieval"]) {
    box.add(new TextRenderable(renderer, { content: row }));
  }
  return box;
}

// The row index of the first frame line containing `needle`, or -1. Frames are captured whole; the
// connectedness assertions compare these indexes (adjacent rows = a connected block).
function rowOf(frame: string, needle: string): number {
  return frame.split("\n").findIndex((l) => l.includes(needle));
}

test("the lesson column is one connected block at the bottom (golden frame)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(80, 24);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      input: { submit: () => {} },
    });
    shell.setPanel(panel(renderer), 5);
    shell.mount(markdownPrefab, { text: "NARRATION: watch the worked example below." }, "flow");
    // A finished prior step, folded to its one-line summary (the compact history entry).
    const prior = shell.mount(markdownPrefab, { text: "PRIOR-STEP-BODY" }, "flow");
    shell.collapseActivity(prior.id, "Anchor idea — done");
    // The active card on the stage: a small (3-row) worked-example stand-in.
    shell.mount(
      markdownPrefab,
      { text: "ACTIVE-CARD-TOP\n\ncard middle row\n\nACTIVE-CARD-BOTTOM" },
      "focus",
    );
    await renderOnce();
    await renderOnce(); // the fit pass — the stage snaps from its clamp to the card's 3 rows
    const frame = captureCharFrame();

    // Narration → fold → card → input are ADJACENT rows: no void inside the reading block.
    const narration = rowOf(frame, "NARRATION");
    const fold = rowOf(frame, "✓ Anchor idea — done");
    const cardTop = rowOf(frame, "ACTIVE-CARD-TOP");
    const cardBottom = rowOf(frame, "ACTIVE-CARD-BOTTOM");
    const input = rowOf(frame, "type your answer");
    expect(narration).toBeGreaterThan(-1);
    expect(fold).toBe(narration + 1);
    expect(cardTop).toBe(fold + 1);
    expect(cardBottom).toBe(cardTop + 2);
    expect(input).toBe(cardBottom + 1);

    // The free space collects in ONE place — between the panel and the narration — not around
    // the card. (The panel is 5 rows; anything between it and the narration must be blank.)
    const lines = frame.split("\n");
    for (let row = 5; row < narration; row++) {
      expect(lines[row]?.trim() ?? "").toBe("");
    }

    // And the whole composed frame is locked as a golden.
    expect(frame).toMatchSnapshot();
  } finally {
    renderer.destroy();
  }
});

test("the stage fits its activity's height — a short card reserves no dead clamp padding", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 24);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      input: { submit: () => {} },
    });
    shell.mount(markdownPrefab, { text: "ONE-LINE-CARD" }, "focus");
    await renderOnce();
    await renderOnce(); // the fit pass
    const frame = captureCharFrame();
    // The card sits DIRECTLY above the input: a 1-row activity gets a 1-row stage, not the ~13-row
    // clamp with a dead void under the card (the live complaint).
    expect(rowOf(frame, "type your answer")).toBe(rowOf(frame, "ONE-LINE-CARD") + 1);
  } finally {
    renderer.destroy();
  }
});

test("a growing stage activity re-fits the stage (still clamped)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 24);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      input: { submit: () => {} },
    });
    // A bare column box driven directly through mountFocus, so the test can grow it after the fit
    // (a worked example revealing more steps grows exactly like this — children added to its root).
    const activity = new BoxRenderable(renderer, {
      id: "growing-activity",
      flexDirection: "column",
      width: "100%",
    });
    const line = (t: string) =>
      new TextRenderable(renderer, { content: t, width: "100%", flexShrink: 0 });
    activity.add(line("STEP-1"));
    shell.mountFocus(activity);
    await renderOnce();
    await renderOnce();
    let frame = captureCharFrame();
    expect(rowOf(frame, "type your answer")).toBe(rowOf(frame, "STEP-1") + 1);

    // The activity reveals two more rows — onSizeChange re-fires and the stage grows to hold them.
    activity.add(line("STEP-2"));
    activity.add(line("STEP-3"));
    await renderOnce();
    await renderOnce();
    frame = captureCharFrame();
    expect(rowOf(frame, "STEP-1")).toBeGreaterThan(-1);
    expect(rowOf(frame, "STEP-3")).toBe(rowOf(frame, "STEP-1") + 2);
    expect(rowOf(frame, "type your answer")).toBe(rowOf(frame, "STEP-3") + 1);
  } finally {
    renderer.destroy();
  }
});

test("an overflowing transcript follows the newest block (sticky bottom)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(60, 12);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), {
      mode: "alternate-screen",
      input: { submit: () => {} },
    });
    for (let i = 0; i < 30; i++) {
      shell.mount(markdownPrefab, { text: `chat-line-${i}` }, "flow");
    }
    await renderOnce();
    await renderOnce();
    const frame = captureCharFrame();
    // The view is pinned to the tail: the newest line shows right above the input, the earliest is
    // scrolled off (the chat posture — new content is what the learner is reading).
    expect(frame).toContain("chat-line-29");
    expect(frame).not.toContain("chat-line-0\n");
    expect(rowOf(frame, "type your answer")).toBe(rowOf(frame, "chat-line-29") + 1);
  } finally {
    renderer.destroy();
  }
});

// The fold-deletes-the-wrong-card regression (live: folding a finished step made the tutor's EARLIER
// narration vanish). Root cause: every markdown card shared the fixed root id "markdown", the Shell
// tracks and removes mounts by renderable id, and opentui's remove-by-id takes the FIRST match — so
// collapsing the finished card removed the narration and left the finished card as a destroyed ghost.
// Unique per-mount ids (markdown-<n>) make the fold hit exactly the card it was asked to fold.
test("folding one markdown activity never deletes an earlier markdown card (unique ids)", async () => {
  const { renderer, renderOnce, captureCharFrame } = await setupRenderer(70, 18);
  try {
    const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
    const narration = shell.mount(markdownPrefab, { text: "NARRATION-STAYS" }, "flow");
    const finished = shell.mount(markdownPrefab, { text: "FINISHED-STEP-BODY" }, "flow");
    expect(finished.id).not.toBe(narration.id); // the collision was the bug
    shell.collapseActivity(finished.id, "finished step — done");
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("NARRATION-STAYS"); // the earlier card survives the fold…
    expect(frame).toContain("✓ finished step — done"); // …and the summary line landed
    expect(frame).not.toContain("FINISHED-STEP-BODY"); // …for the card that actually finished
  } finally {
    renderer.destroy();
  }
});

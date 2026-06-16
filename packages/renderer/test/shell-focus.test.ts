import { afterEach, describe, expect, test } from "bun:test";
import { markdownPrefab } from "../src/prefabs/markdown";
import { Shell } from "../src/shell";
import { ScriptedClient, setupRenderer } from "./helpers";

// The `focus` placement (CONTEXT: Placement focus; Phase 3a — "bounded stage + plan spine"). The old
// full-terminal takeover is gone: a focus activity now mounts into a BOUNDED STAGE inside the column,
// ABOVE the always-visible learner-message input — the input bar never disappears. These prove the
// activity shows on the stage WITHOUT hiding the transcript/input, that unmount clears the stage, that a
// second focus mount replaces the first (a takeover, not a stack), and that the persistent RESTRICTED
// badge stays visible across a stage activity (the column is never hidden now).

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

async function focusShell(withInput = false) {
  const setup = await setupRenderer(50, 16);
  disposers.push(() => setup.renderer.destroy());
  const shell = new Shell(setup.renderer, new ScriptedClient(), {
    mode: "alternate-screen",
    ...(withInput ? { input: { clock: () => 0 } } : {}),
  });
  disposers.push(() => shell.destroy());
  return { setup, shell };
}

describe("Shell.mountFocus — bounded stage (input always visible)", () => {
  test("a focus mount lands on the stage WITHOUT hiding the transcript", async () => {
    const { setup, shell } = await focusShell();
    // The conversation chrome shows first.
    shell.mount(markdownPrefab, { text: "TRANSCRIPT-LINE" }, "flow");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("TRANSCRIPT-LINE");

    // A focus mount shows the activity on the bounded stage — and the transcript is STILL visible (the
    // input bar never disappears; the activity is bounded, not a full-screen takeover).
    const focused = shell.mount(markdownPrefab, { text: "STAGE-ACTIVITY" }, "focus");
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("STAGE-ACTIVITY");
    expect(frame).toContain("TRANSCRIPT-LINE");
    expect(focused.id).toBeDefined();
  });

  test("the learner-message input stays visible with a focus activity mounted", async () => {
    const { setup, shell } = await focusShell(true);
    shell.mount(markdownPrefab, { text: "STAGE-ACTIVITY" }, "focus");
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    // Both the activity and the always-visible input placeholder are on screen — the Phase 3a fix.
    expect(frame).toContain("STAGE-ACTIVITY");
    expect(frame).toContain("message your tutor");
  });

  test("unmounting the stage activity clears it, leaving the transcript", async () => {
    const { setup, shell } = await focusShell();
    shell.mount(markdownPrefab, { text: "TRANSCRIPT-LINE" }, "flow");
    const focused = shell.mount(markdownPrefab, { text: "STAGE-ACTIVITY" }, "focus");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("STAGE-ACTIVITY");

    shell.unmount(focused.id);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("TRANSCRIPT-LINE");
    expect(frame).not.toContain("STAGE-ACTIVITY");
  });

  test("a second focus mount replaces the first (a takeover, not a stack)", async () => {
    const { setup, shell } = await focusShell();
    shell.mount(markdownPrefab, { text: "FIRST-SIM" }, "focus");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("FIRST-SIM");

    const second = shell.mount(markdownPrefab, { text: "SECOND-SIM" }, "focus");
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("SECOND-SIM");
    expect(frame).not.toContain("FIRST-SIM");

    // Unmounting the active (second) stage activity clears the stage.
    shell.unmount(second.id);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("SECOND-SIM");
  });

  test("overlay is still render-deferred at the prefab seam (only focus was promoted)", async () => {
    const { shell } = await focusShell();
    expect(() => shell.mount(markdownPrefab, { text: "x" }, "overlay")).toThrow("render-deferred");
  });

  // dogfood Finding 2 (ADR-0027): the RESTRICTED indicator must stay visible while a focus activity is
  // up. With the bounded-stage layout the column is never hidden, so the persistent badge simply stays
  // pinned at the top in every state — proven here across a stage mount and its unmount.
  test("a persistent restricted notice stays visible with a focus activity and after it clears", async () => {
    const { setup, shell } = await focusShell();
    shell.showPersistentNotice("RESTRICTED — custom widgets are paused (untrusted source)", "info");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("RESTRICTED");

    const focused = shell.mount(markdownPrefab, { text: "STAGE-ACTIVITY" }, "focus");
    await setup.renderOnce();
    const inFocus = setup.captureCharFrame();
    expect(inFocus).toContain("STAGE-ACTIVITY");
    expect(inFocus).toContain("RESTRICTED");

    shell.unmount(focused.id);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("RESTRICTED");
  });

  test("a repeat persistent notice restamps the same badge (no duplicate; daemon re-emits on attach)", async () => {
    const { setup, shell } = await focusShell();
    shell.showPersistentNotice("RESTRICTED — one", "info");
    shell.showPersistentNotice("RESTRICTED — two", "info");
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("RESTRICTED — two");
    expect(frame).not.toContain("RESTRICTED — one");
  });
});

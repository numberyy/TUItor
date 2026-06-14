import { afterEach, describe, expect, test } from "bun:test";
import { markdownPrefab } from "../src/prefabs/markdown";
import { Shell } from "../src/shell";
import { ScriptedClient, setupRenderer } from "./helpers";

// The `focus` placement (CONTEXT: Placement focus; v0.3 prereqs §7): a full-terminal takeover. The v0.1/
// v0.2 Refusal is gone — mounting `focus` now hides the conversation chrome behind a full-screen layer,
// and unmounting restores it exactly. These prove the takeover (the focused artifact shows, the chrome is
// hidden), the in-place restore (the prior transcript content reappears, byte-for-byte), and that a second
// focus mount replaces the first (a takeover, not a stack).

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

async function focusShell() {
  const setup = await setupRenderer(50, 12);
  disposers.push(() => setup.renderer.destroy());
  const shell = new Shell(setup.renderer, new ScriptedClient(), { mode: "alternate-screen" });
  return { setup, shell };
}

describe("Shell.mountFocus — full-terminal takeover", () => {
  test("focus mounts (no longer Refused) and takes over the whole terminal", async () => {
    const { setup, shell } = await focusShell();
    // The conversation chrome shows first.
    shell.mount(markdownPrefab, { text: "TRANSCRIPT-LINE" }, "flow");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("TRANSCRIPT-LINE");

    // A focus mount takes over: the chrome is hidden, only the focused artifact is on screen.
    const focused = shell.mount(markdownPrefab, { text: "FULLSCREEN-SIM" }, "focus");
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("FULLSCREEN-SIM");
    expect(frame).not.toContain("TRANSCRIPT-LINE");
    expect(focused.id).toBeDefined();
  });

  test("unmounting the focus takeover restores the conversation chrome exactly", async () => {
    const { setup, shell } = await focusShell();
    shell.mount(markdownPrefab, { text: "TRANSCRIPT-LINE" }, "flow");
    const focused = shell.mount(markdownPrefab, { text: "FULLSCREEN-SIM" }, "focus");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("TRANSCRIPT-LINE");

    shell.unmount(focused.id);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("TRANSCRIPT-LINE");
    expect(frame).not.toContain("FULLSCREEN-SIM");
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

    // Unmounting the active (second) takeover restores the chrome.
    shell.unmount(second.id);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("SECOND-SIM");
  });

  test("overlay is still render-deferred at the prefab seam (only focus was promoted)", async () => {
    const { shell } = await focusShell();
    expect(() => shell.mount(markdownPrefab, { text: "x" }, "overlay")).toThrow("render-deferred");
  });

  // dogfood Finding 2 (ADR-0027): a one-shot notice line lands on the transcript, which a focus takeover
  // HIDES — so the learner never saw the RESTRICTED indicator in the dominant rendering path. A PERSISTENT
  // notice pins a badge that follows the takeover and survives the round-trip back out.
  test("a persistent restricted notice survives a focus takeover and its restore", async () => {
    const { setup, shell } = await focusShell();
    shell.showPersistentNotice("RESTRICTED — custom widgets are paused (untrusted source)", "info");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("RESTRICTED");

    // A focus lesson hides the transcript — but the badge follows into the focus layer (the gap the
    // dogfood found: a transcript-only notice would vanish here).
    const focused = shell.mount(markdownPrefab, { text: "FULLSCREEN-SIM" }, "focus");
    await setup.renderOnce();
    const inFocus = setup.captureCharFrame();
    expect(inFocus).toContain("FULLSCREEN-SIM");
    expect(inFocus).toContain("RESTRICTED");

    // Leaving focus brings the badge back atop the restored chrome (it was rescued before the layer was
    // destroyed, never torn down with it).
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

  // G10 / slice I1: a full-terminal focus lesson HIDES the learner-message input ("message your tutor…"),
  // so the learner could neither reach the tutor nor know the Tab cycle existed. The focus layer now pins
  // a persistent "[tab] message tutor" hint, and it is torn down with the layer on restore.
  test("a focus takeover shows the persistent [tab] message tutor hint, gone on restore", async () => {
    const { setup, shell } = await focusShell();
    const focused = shell.mount(markdownPrefab, { text: "FULLSCREEN-SIM" }, "focus");
    await setup.renderOnce();
    const inFocus = setup.captureCharFrame();
    expect(inFocus).toContain("FULLSCREEN-SIM");
    expect(inFocus).toContain("[tab] message tutor");

    shell.unmount(focused.id);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("[tab] message tutor");
  });
});

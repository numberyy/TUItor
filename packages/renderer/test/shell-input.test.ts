import { expect, test } from "bun:test";
import { Shell } from "../src/shell";
import { ScriptedClient, settle, setupRenderer } from "./helpers";

// Learner-message footer input tests (live-session loop design §3). When the Shell is given an
// `input` clock it adds a single-line footer input; on Enter it emits a `learner_message` event
// through Dispatch (the only event that wakes the agent immediately, doc 6 §4) and clears. The
// renderer moves no protocol state here — it reports the happening. A blank submit is a no-op. With
// no `input` option the Shell has no input (the playback/test layout is unchanged). No real terminal.

async function liveShell(clockMs = 1234) {
  const setup = await setupRenderer(64, 18);
  const client = new ScriptedClient([{ method: "emitEvent", reply: { ok: { ingested: true } } }]);
  const shell = new Shell(setup.renderer, client, {
    mode: "alternate-screen",
    input: { clock: () => clockMs },
  });
  // Dispose the SHELL before the renderer: a footer Enter starts the live thinking ticker
  // (setThinking), and shell.destroy() stops it — otherwise the interval leaks past this test and
  // later fires refreshThinking() against the destroyed renderer, crashing unrelated suites.
  return {
    setup,
    client,
    shell,
    dispose: () => {
      shell.destroy();
      setup.renderer.destroy();
    },
  };
}

test("the input is present only when the input option is given", async () => {
  const setup = await setupRenderer(64, 18);
  try {
    const plain = new Shell(setup.renderer, new ScriptedClient(), { mode: "alternate-screen" });
    expect(plain.input).toBeUndefined();
  } finally {
    setup.renderer.destroy();
  }
  const { shell, dispose } = await liveShell();
  try {
    expect(shell.input).toBeDefined();
  } finally {
    dispose();
  }
});

test("typing a message and pressing Enter emits a learner_message event with the typed text and clock atMs", async () => {
  const { setup, client, shell, dispose } = await liveShell(1234);
  try {
    await setup.renderOnce();
    shell.input?.focus();
    setup.mockInput.typeText("how does borrowing work?");
    setup.mockInput.pressEnter();
    await settle();
    const call = client.last("emitEvent");
    expect(call?.params).toEqual({
      event: { kind: "learner_message", atMs: 1234, text: "how does borrowing work?" },
    });
    // The input clears after submit so the next message starts fresh.
    expect(shell.input?.value).toBe("");
  } finally {
    dispose();
  }
});

test("a blank submit is a no-op — no empty wake reaches the agent", async () => {
  const { setup, client, shell, dispose } = await liveShell();
  try {
    await setup.renderOnce();
    shell.input?.focus();
    setup.mockInput.pressEnter(); // nothing typed
    await settle();
    expect(client.count("emitEvent")).toBe(0);
  } finally {
    dispose();
  }
});

test("a whitespace-only submit is a no-op (trimmed to empty)", async () => {
  const { setup, client, shell, dispose } = await liveShell();
  try {
    await setup.renderOnce();
    shell.input?.focus();
    setup.mockInput.typeText("   ");
    setup.mockInput.pressEnter();
    await settle();
    expect(client.count("emitEvent")).toBe(0);
  } finally {
    dispose();
  }
});

test("two messages emit two events in order", async () => {
  const { setup, client, shell, dispose } = await liveShell();
  try {
    await setup.renderOnce();
    shell.input?.focus();
    setup.mockInput.typeText("first");
    setup.mockInput.pressEnter();
    await settle();
    setup.mockInput.typeText("second");
    setup.mockInput.pressEnter();
    await settle();
    const events = client.calls.filter((c) => c.method === "emitEvent");
    expect(events.length).toBe(2);
    expect((events[0]?.params.event as { text: string }).text).toBe("first");
    expect((events[1]?.params.event as { text: string }).text).toBe("second");
  } finally {
    dispose();
  }
});

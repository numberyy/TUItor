import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { type DispatchResponse, PROTOCOL_VERSION, type Refusal } from "@tuitor/schemas";
import type { DispatchCall, DispatchClient } from "../src/client";

// Test scaffolding for the renderer. Deterministic and token-free: a TestRenderer drives
// golden char frames, and a scripted DispatchClient records every Prefab call and answers
// from a fixed script — no daemon, no socket, no clock. This is the seam that lets the UI
// be exercised exactly as the playback driver and (step 10) the real socket client will.

export async function setupRenderer(width = 80, height = 24): Promise<TestRendererSetup> {
  const setup = await createTestRenderer({ width, height });
  // Explicitly pause the control state: an animated component's requestLive (PluginHost) must NOT
  // auto-start the real render loop under test — the loop would race the manual renderOnce frame
  // stepping and make golden frames nondeterministic. Paused, requestLive still counts (the refcount
  // is assertable) but only renderOnce drives frames — the same scripted posture as everything else.
  setup.renderer.pause();
  return setup;
}

// Mount one interactive Prefab, focus it so its key handler receives input, and hand back
// the setup plus the scripted client the test asserts against. The returned `dispose`
// destroys the renderer (avoids the shared-console listener accumulation across tests).
export async function mountInteractive<P>(
  def: {
    mount: (m: {
      ctx: TestRendererSetup["renderer"];
      props: P;
      client: DispatchClient;
    }) => import("@opentui/core").BoxRenderable;
  },
  props: P,
  client: DispatchClient,
  width = 80,
  height = 16,
): Promise<TestRendererSetup & { dispose: () => void }> {
  const setup = await setupRenderer(width, height);
  const root = def.mount({ ctx: setup.renderer, props, client });
  setup.renderer.root.add(root);
  await setup.renderOnce();
  root.focus();
  return { ...setup, dispose: () => setup.renderer.destroy() };
}

// A recorded Prefab call plus its scripted answer. The scripted client appends the call to
// `calls` (the interaction assertions read this) and returns the matching response.
export type Scripted = {
  // Match on method; the first matcher whose predicate passes answers. Later entries win
  // ties only if earlier ones don't match (declaration order).
  method: string;
  // Optional finer predicate over the params (e.g. only the third hint).
  when?: (params: Record<string, unknown>) => boolean;
  // The value an `ok` response carries, a Refusal, or `throws` to reject the call() promise
  // (a dropped daemon, a socket error) — the prefab must surface that loudly, never wedge.
  reply: { ok: unknown } | { refusal: Refusal } | { throws: string };
};

export class ScriptedClient implements DispatchClient {
  readonly calls: DispatchCall[] = [];
  private readonly perMethodCount = new Map<string, number>();

  constructor(private readonly script: Scripted[] = []) {}

  async call(call: DispatchCall): Promise<DispatchResponse> {
    this.calls.push(call);
    const n = (this.perMethodCount.get(call.method) ?? 0) + 1;
    this.perMethodCount.set(call.method, n);
    const match = this.script.find(
      (s) => s.method === call.method && (s.when ? s.when(call.params) : true),
    );
    if (match && "throws" in match.reply) throw new Error(match.reply.throws);
    const result =
      match && "refusal" in match.reply
        ? ({ outcome: "refusal", refusal: match.reply.refusal } as const)
        : ({ outcome: "ok", value: match && "ok" in match.reply ? match.reply.ok : null } as const);
    return {
      protocolVersion: PROTOCOL_VERSION,
      callId: `script-${this.calls.length}`,
      elapsedMs: 0,
      result,
    };
  }

  // How many times a method was called — the rapid-repeat assertions count this.
  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  last(method: string): DispatchCall | undefined {
    return [...this.calls].reverse().find((c) => c.method === method);
  }
}

// A canonical Refusal the reveal-before-attempt tests render. Mirrors the Registrar's own
// `mayReveal` refusal shape so the UI test exercises the real wording path.
export function revealRefusal(item: string): Refusal {
  return {
    refused: "reveal",
    reason: `no attempt on ${item}; reveal requires a prior attempt`,
    permitted: [{ method: "hint", description: "hint level 1 available" }],
  };
}

export function hintExhaustedRefusal(item: string): Refusal {
  return {
    refused: "hint",
    reason: `all hints (1-3) for ${item} already delivered`,
    permitted: [{ method: "reveal", description: "the full hint ladder is exhausted" }],
  };
}

// Flush microtasks: Prefab key handlers fire async Dispatch calls (`void this.submit()`),
// so a test waits for those to settle before asserting on calls or re-rendering. A fixed
// number of microtask turns is enough — there is no timer, no network, nothing to sleep on.
export async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

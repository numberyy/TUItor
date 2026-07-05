import { afterEach, describe, expect, test } from "bun:test";
import type { TestRendererSetup } from "@opentui/core/testing";
import { MANIFEST_VERSION, type Manifest } from "@tuitor/schemas";
import {
  type ComponentCrash,
  type ComponentEvent,
  type GeneratedComponentModule,
  PluginHost,
} from "../src/plugin-host";
import { Shell } from "../src/shell";
import {
  crashesOnFrame,
  crashesOnMount,
  emitsUndeclared,
  component as fixtureComponent,
  renders,
} from "./fixtures/components";
import { ScriptedClient, setupRenderer } from "./helpers";

// PluginHost (STEP A): load a fixture Generated Component under supervision, prove a clean one renders,
// a crashing one lands on the Floor within one frame with the crash reported, an undeclared emission is
// dropped + counted, and the manifest is parsed without executing the module. Zero-token: the fixture
// components (./fixtures/components.ts) are the deterministic driver, mirroring the scripted agent.

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

// A v1 manifest the fixtures pair with. `events` declares `ready` (so the renders/emitsUndeclared
// fixtures' declared emission is forwarded) and deliberately does NOT declare the made-up names the
// undeclared-emission fixture also emits (so the drop path is exercised). description is the Floor's
// source text.
function manifest(over: Partial<Manifest> = {}): Manifest {
  return {
    manifestVersion: MANIFEST_VERSION,
    name: "fixture",
    version: "1.0.0",
    description: "A fixture component that would have shown a small card.",
    propsSchema: { type: "object" },
    events: [{ name: "ready", payloadSchema: { type: "object" } }],
    capabilities: ["none"],
    provenance: { sessionId: "test-session", tainted: false },
    ...over,
  };
}

// Build a PluginHost over a fixture factory, capturing emitted events and crash reports. `load` is
// injected with the fixture module directly (the scripted-adapter posture); the real-import path is
// covered by a dedicated test below.
async function host(
  factory: GeneratedComponentModule["component"],
  over: { manifest?: Partial<Manifest>; props?: unknown; handle?: string } = {},
): Promise<{
  setup: TestRendererSetup;
  host: PluginHost;
  events: ComponentEvent[];
  crashes: ComponentCrash[];
}> {
  const setup = await setupRenderer();
  disposers.push(() => setup.renderer.destroy());
  const events: ComponentEvent[] = [];
  const crashes: ComponentCrash[] = [];
  const m = manifest(over.manifest);
  const h = await PluginHost.mount(
    setup.renderer,
    { name: m.name, version: m.version, source: "<fixture>", manifest: m },
    {
      handle: over.handle ?? "h1",
      props: over.props,
      sink: (e) => events.push(e),
      report: (c) => crashes.push(c),
      load: async () => ({ component: factory }),
    },
  );
  setup.renderer.root.add(h.root);
  await setup.renderOnce();
  return { setup, host: h, events, crashes };
}

describe("PluginHost", () => {
  test("loads and renders a fixture component", async () => {
    const { host: h, events, crashes, setup } = await host(renders, { props: { label: "alpha" } });
    expect(h.isFloored()).toBe(false);
    expect(crashes).toHaveLength(0);
    // The declared emission reached the sink, renderer-attributed.
    expect(events).toEqual([{ name: "ready", payload: { label: "alpha" } }]);
    // The component's own text rendered (props threaded through, frozen).
    expect(setup.captureCharFrame()).toContain("rendered: alpha");
  });

  test("a crash at mount lands on the Floor within one frame and is reported", async () => {
    const { host: h, crashes, setup } = await host(crashesOnMount);
    // Floored synchronously at mount — before the first frame even completed.
    expect(h.isFloored()).toBe(true);
    expect(crashes).toHaveLength(1);
    expect(crashes[0]).toMatchObject({ handle: "h1", name: "fixture", phase: "mount" });
    expect(crashes[0]?.traceback).toContain("deliberate mount-time failure");
    // The Floor (built from manifest.description) is on screen; no stack trace leaks to the learner.
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("would have shown a small card");
    expect(frame).not.toContain("deliberate mount-time failure");
  });

  test("a crash on a later frame lands on the Floor within one frame and is reported", async () => {
    // The host() helper already ran one supervised frame (frame 1) during setup; the fixture throws
    // on frame 3, so it survives one more frame, then floors on the next.
    const { host: h, crashes, setup } = await host(crashesOnFrame);
    expect(h.isFloored()).toBe(false);
    await setup.renderOnce(); // frame 2 — still clean
    expect(h.isFloored()).toBe(false);
    await setup.renderOnce(); // frame 3 → the fixture throws → Floor within this frame
    expect(h.isFloored()).toBe(true);
    expect(crashes).toHaveLength(1);
    expect(crashes[0]).toMatchObject({ phase: "render" });
    expect(crashes[0]?.traceback).toContain("frame-3");
    // Reported exactly once even as further frames run (the latch + frame-callback removal).
    await setup.renderOnce();
    await setup.renderOnce();
    expect(crashes).toHaveLength(1);
    expect(setup.captureCharFrame()).toContain("would have shown a small card");
  });

  test("an undeclared event is dropped, counted, and never forwarded", async () => {
    const { host: h, events } = await host(emitsUndeclared);
    // Only the declared `ready` reached the sink; the two made-up names were dropped at the seam.
    expect(events).toEqual([{ name: "ready", payload: {} }]);
    expect(h.undeclaredEvents).toBe(2);
    expect(h.isFloored()).toBe(false);
  });

  test("the Floor is built from the manifest without executing the module (ADR-0007)", async () => {
    // The Floor's source text is manifest.description — data the host reads with the module source
    // NEVER loaded. A `load` that records whether it ran proves it: the Floor renders the description
    // (a load crash, because the module produced no factory) while `load` itself is what failed, not
    // the running of any component code. The manifest is parsed as data, fully independent of source.
    const setup = await setupRenderer();
    disposers.push(() => setup.renderer.destroy());
    const crashes: ComponentCrash[] = [];
    let loadSawSource: string | undefined;
    const m = manifest({ description: "A static description nobody had to run code to read." });
    const h = await PluginHost.mount(
      setup.renderer,
      { name: m.name, version: m.version, source: "<never-runs>", manifest: m },
      {
        handle: "h2",
        sink: () => {},
        report: (c) => crashes.push(c),
        // A module with no `component`/`default` export: the host loads it but runs no factory.
        load: async (src) => {
          loadSawSource = src;
          return {} as GeneratedComponentModule;
        },
      },
    );
    setup.renderer.root.add(h.root);
    await setup.renderOnce();
    // The host floored from the manifest description with no component code executed.
    expect(h.isFloored()).toBe(true);
    expect(crashes[0]).toMatchObject({ phase: "load" });
    expect(setup.captureCharFrame()).toContain("nobody had to run code to read");
    // The only thing `load` ever saw was the opaque source text — the manifest fields (description,
    // declared events) were read by the host as data, never by running `source`.
    expect(loadSawSource).toBe("<never-runs>");
  });

  test("loads through a real dynamic import (the live load seam)", async () => {
    // The injected `load` seam used above stands in for `import()`; here the host loads the fixture
    // module through an actual dynamic import by URL, so the real load path is covered, not just the stub.
    const setup = await setupRenderer();
    disposers.push(() => setup.renderer.destroy());
    const events: ComponentEvent[] = [];
    const m = manifest();
    const h = await PluginHost.mount(
      setup.renderer,
      {
        name: m.name,
        version: m.version,
        source: import.meta.resolve("./fixtures/components.ts"),
        manifest: m,
      },
      {
        handle: "h3",
        props: { label: "real-import" },
        sink: (e) => events.push(e),
        report: () => {},
        load: (src) => import(src),
      },
    );
    setup.renderer.root.add(h.root);
    await setup.renderOnce();
    expect(h.isFloored()).toBe(false);
    // The fixture's `component`/`default` export is the `renders` factory; its declared emission fired.
    expect(events).toEqual([{ name: "ready", payload: { label: "real-import" } }]);
    expect(fixtureComponent).toBe(renders);
  });
});

describe("Shell.mountComponent (the mount seam)", () => {
  async function mountThroughShell(
    factory: GeneratedComponentModule["component"],
    placement: "flow" | "pinned" = "flow",
    props?: unknown,
  ) {
    const setup = await setupRenderer(60, 14);
    disposers.push(() => setup.renderer.destroy());
    const shell = new Shell(setup.renderer, new ScriptedClient(), { mode: "alternate-screen" });
    const m = manifest();
    const h = await PluginHost.mount(
      setup.renderer,
      { name: m.name, version: m.version, source: "<fixture>", manifest: m },
      {
        handle: "hc",
        props,
        sink: () => {},
        report: () => {},
        load: async () => ({ component: factory }),
      },
    );
    const mounted = shell.mountComponent(h, placement);
    await setup.renderOnce();
    return { setup, shell, host: h, mounted };
  }

  test("a component mounts into the transcript through the Shell mount seam", async () => {
    const {
      setup,
      host: h,
      mounted,
    } = await mountThroughShell(renders, "flow", { label: "shelltest" });
    // The Shell placed the host's stable root box and tracks it by that id.
    expect(mounted.id).toBe(h.root.id);
    expect(setup.captureCharFrame()).toContain("rendered: shelltest");
  });

  test("a crash swaps the Floor in place under the same Shell handle (no re-map)", async () => {
    const { setup, host: h, mounted } = await mountThroughShell(crashesOnMount);
    // The crash floored the host, but the Shell-facing renderable is the SAME root box — the pane's
    // contents were replaced in place, so the live driver's handle→renderable map never goes stale.
    expect(h.isFloored()).toBe(true);
    expect(mounted.renderable).toBe(h.root);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("would have shown a small card");
  });

  test("the overlay placement is render-deferred at the component seam too (focus takes over)", async () => {
    const setup = await setupRenderer(40, 12);
    disposers.push(() => setup.renderer.destroy());
    const shell = new Shell(setup.renderer, new ScriptedClient(), { mode: "alternate-screen" });
    const m = manifest();
    const h = await PluginHost.mount(
      setup.renderer,
      { name: m.name, version: m.version, source: "<fixture>", manifest: m },
      {
        handle: "hc",
        sink: () => {},
        report: () => {},
        load: async () => ({ component: renders }),
      },
    );
    // "overlay" is a valid Placement in the schema but render-deferred at this layer — it throws.
    expect(() => shell.mountComponent(h, "overlay")).toThrow("render-deferred");
  });

  // The live "static animation" break: opentui drives frame callbacks ONLY while the render loop
  // runs, and the loop runs only while someone holds a requestLive. A component that registers an
  // onFrame tick must therefore hold a live-loop request for its lifetime — without it, every
  // animated T3 component froze at frame 0 in a real session (the tick was registered but never
  // fired; renders happen on demand). Mutation-check: drop the requestLive in PluginHost.run and
  // the first assertion goes RED.
  test("an animated component holds a live-loop request; crash releases it (the frozen-animation break)", async () => {
    const { setup, host: h } = await host(crashesOnFrame);
    expect(setup.renderer.liveRequestCount).toBe(1); // the tick registered → the loop is requested
    await setup.renderOnce(); // frame 2 — still clean, still live
    expect(setup.renderer.liveRequestCount).toBe(1);
    await setup.renderOnce(); // frame 3 → the fixture throws → Floor + the live request released
    expect(h.isFloored()).toBe(true);
    expect(setup.renderer.liveRequestCount).toBe(0);
  });

  test("a static component requests no live loop, and destroy releases an animated one's", async () => {
    const staticMount = await host(renders);
    expect(staticMount.setup.renderer.liveRequestCount).toBe(0); // no tick → no loop cost
    const animated = await host(crashesOnFrame);
    expect(animated.setup.renderer.liveRequestCount).toBe(1);
    animated.host.destroy();
    expect(animated.setup.renderer.liveRequestCount).toBe(0);
  });
});

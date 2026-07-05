import {
  BoxRenderable,
  type CliRenderer,
  fg,
  type Renderable,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { DeclaredEvent, Manifest } from "@tuitor/schemas";
import { theme } from "./theme";

// PluginHost (CONTEXT: PluginHost; v0.3 prereqs §2) — the renderer-side module that loads and
// supervises Generated Component code. Accident containment, NOT a sandbox (ADR-0006): the real
// trust boundary is the human review at bless/approve; everything here is honest-mistake
// containment so one bad component cannot take the session down. It does exactly three things:
//
//   1. Loads a component module by dynamic import — ONLY after the daemon has cleared the mount at
//      Dispatch (the caller, Shell.mountComponent, is reached only past the taint/rung gate). The
//      PluginHost owns the import; nothing else in the renderer imports component text.
//   2. Injects capabilities, never ambient access: the component factory receives exactly an `emit`
//      callback (filtered against the manifest's declared events) and its `props` (frozen). No
//      DispatchClient, no renderer globals — a component cannot reach learner memory or the wire.
//   3. Supervises: it catches at load, at first render, and on every frame (setFrameCallback). On
//      any throw it swaps the Floor (a plain card built mechanically from manifest.description,
//      ADR-0007) into the same pane within one frame and reports the crash through the injected
//      reporter so it reaches the agent's next Digest. The session never blocks.
//
// opentui 0.4.1 ships a slot-registry plugin system (createCoreSlotRegistry / onPluginError), but
// that model is for synchronous in-process slot renderers contributing nodes to a registry — it
// does not dynamic-import arbitrary module text, inject our `{emit, props}` capability shape, build
// a manifest-driven Floor, or report to Dispatch. Per v0.3 prereqs blocking-ambiguity #2, the
// PluginHost therefore implements its own dynamic-import + try/catch + frame-level crash detection
// rather than forcing T3 through the slot registry.

// Repair budget (v0.3 prereqs §2): the fixed number of times the agent may re-author a crashed
// component before the ladder drops to T2. A named constant so the spike can tune it in one place;
// the PluginHost itself does not count repairs (the agent side does), it only surfaces the constant
// so the crash report can name the budget the agent is spending against.
export const COMPONENT_REPAIR_BUDGET = 3;

// The capability surface a Generated Component factory is handed — and the ONLY things it gets.
// `emit`/`props` are the capabilities (the sole ways a component touches the outside: declared
// events out, props in). `ctx`/`container` are the local render substrate, exactly as a Prefab's
// `mount` receives the RenderContext (prefab.ts): the component builds its renderables under
// `container` using `ctx`. There is deliberately no DispatchClient and no renderer global here.
export type ComponentHost = {
  ctx: RenderContext;
  // The host-owned pane the component renders into. The component adds its subtree here; the
  // PluginHost owns this box's lifecycle (it is what gets cleared and replaced by the Floor).
  container: BoxRenderable;
  // Emit a declared event. Filtered against manifest.events: a declared name is renderer-attributed
  // (forwarded to the sink); an undeclared name is dropped, counted, and logged (accident telemetry).
  emit: (name: string, payload: unknown) => void;
  // The component's props, frozen — a component reads them, it never mutates the artifact's props.
  props: Readonly<unknown>;
  // Register per-frame work (an animation tick). The PluginHost wraps it in the crash supervisor, so
  // a throw on any frame lands on the Floor within that frame instead of escaping into the render
  // loop. A static component never calls this and costs nothing per frame.
  onFrame: (tick: (frame: number) => void) => void;
};

// What a Generated Component module must export: a `component` factory (or a default export of the
// same shape). The factory builds the component's renderable subtree under `host.container` using
// `host.ctx`, wiring interaction to `host.emit`. It may return a Renderable (added to the container
// for it) or build into the container directly and return nothing. A factory that throws is a load/
// mount crash the supervisor catches — the same Floor path as a frame-time throw.
// `void` (not `undefined`) is deliberate: a factory that builds in place has no `return` at all, so
// its inferred type is `void` — `Renderable | undefined` would reject every build-in-place component.
// biome-ignore lint/suspicious/noConfusingVoidType: void = "built in place, returns nothing" here.
export type ComponentFactory = (host: ComponentHost) => Renderable | void;
export type GeneratedComponentModule = {
  component?: ComponentFactory;
  default?: ComponentFactory;
};

// A renderer-attributed event the component emitted (declared in its manifest). The PluginHost
// hands these to the sink the caller injected; the sink is what turns them into a Dispatch emitEvent
// (the wire shape is the caller's concern — the host stays decoupled from it, like the Shell's
// injected onPaste/clock seams). `name` is always one the manifest declared (undeclared ones never
// reach the sink).
export type ComponentEvent = { name: string; payload: unknown };

// A crash report the supervisor produces when a component throws (v0.3 prereqs §2:
// component_crash {handle, name, traceback}). Handed to the injected reporter — the wire shape (an
// emitEvent through Dispatch so it reaches the agent's next Digest) is the caller's concern, kept
// out of the renderer-side host so this module needs no DispatchClient and the daemon's event union
// is not a dependency of STEP A. `phase` says where it threw, for the agent's repair.
export type ComponentCrash = {
  handle: string;
  name: string;
  version: string;
  phase: "load" | "mount" | "render";
  traceback: string;
};

// The seams the PluginHost is wired with. All injected so the host is unit-testable with no daemon,
// no socket, and no real component file: a test passes a `load` that returns a fixture module, a
// `sink` that records emitted events, and a `report` that records crashes (mirroring the scripted
// DispatchClient pattern in the renderer test helpers).
export type PluginHostOptions = {
  // The mount handle the daemon journaled for this component — named in the crash report so the
  // agent's repair and the daemon's bookkeeping line up.
  handle: string;
  // Where renderer-attributed (declared) events go. The live host wires this to a DispatchClient
  // emitEvent; a test records them.
  sink: (event: ComponentEvent) => void;
  // Where crashes go. The live host wires this to a Dispatch emitEvent (component_crash); a test
  // records them. Called exactly once per crash (the supervisor stops the component after the first
  // throw, so a wedged render cannot spam the agent).
  report: (crash: ComponentCrash) => void;
  // The module loader — `(source) => import(...)` over the component text in the live host; a test
  // hands a fixture module directly (or a thrower, for the load-crash path). Injected so STEP A
  // needs no on-disk module and no real `import()` to be exercised.
  load: (source: string) => Promise<GeneratedComponentModule>;
  // The component's instance props, passed frozen to the factory. The generated_component
  // MountArtifact carries no props field yet (canvas.ts), so the caller supplies them explicitly —
  // the bless flow's synthetic/example props in v0.3, `{}` until then. Kept off the manifest, which
  // stays the static description (ADR-0007). Absent → `{}`.
  props?: unknown;
};

// One loaded-and-supervised Generated Component. Built by `mountComponent` after the daemon clears
// the mount; the Shell adds `.root` to the transcript/pane. `root` is stable across a crash — the
// PluginHost swaps the Floor INTO the same root box, so the handle→renderable map the live driver
// keeps never goes stale (the pane stays put, only its contents change). `undeclaredEvents` is the
// accident-telemetry counter (plans/09): how many undeclared emissions were dropped at the seam.
export class PluginHost {
  // The pane the Shell mounts. Owned by the host: the component renders into it, and on a crash the
  // host clears it and adds the Floor — same box, same id, so nothing upstream re-maps a handle.
  readonly root: BoxRenderable;
  // Accident-telemetry counter (ADR-0006 honesty note): undeclared events dropped at the emit seam.
  undeclaredEvents = 0;
  // True once the component has crashed and been replaced by the Floor. Latches: a second throw
  // (e.g. a frame callback firing once more before it is removed) is ignored, so `report` fires once.
  private floored = false;
  private readonly declared: Set<string>;
  private frameCallback?: (deltaTime: number) => Promise<void>;
  // The component's per-frame work, registered via host.onFrame; undefined for a static component.
  private tick?: (frame: number) => void;
  private frame = 0;
  // Whether this host holds a live-loop request (requestLive). opentui renders ON DEMAND: frame
  // callbacks fire only while the render loop runs, and the loop runs only while someone holds a
  // requestLive. Without this, an animated component registers its tick and then freezes at frame 0
  // forever — the render loop never runs, so onFrame never fires (the live "static animation" break).
  // Refcounted by opentui, so paired dropLive on crash/destroy keeps the loop honest.
  private live = false;
  // Latched by destroy(): a late async onFrame registration (a component's stray timer) must not
  // re-request the live loop on a torn-down host — there is no lifecycle left to pair the drop.
  private destroyed = false;

  private constructor(
    private readonly renderer: CliRenderer,
    private readonly manifest: Manifest,
    private readonly version: string,
    private readonly opts: PluginHostOptions,
  ) {
    this.declared = new Set(manifest.events.map((e: DeclaredEvent) => e.name));
    this.root = new BoxRenderable(renderer, {
      id: `component-${opts.handle}`,
      flexDirection: "column",
      width: "100%",
    });
  }

  // Load, mount, and begin supervising a Generated Component. The static entry point: it builds the
  // host, dynamic-imports the module (load crash → Floor), runs the factory (mount crash → Floor),
  // and registers a frame callback so a throw on any later frame also lands on the Floor within that
  // frame. Returns the host whose `.root` the Shell mounts. Never throws: a bad component degrades to
  // the Floor here, it does not propagate up and crash the session (the degradation ladder's mandate).
  static async mount(
    renderer: CliRenderer,
    artifact: { name: string; version: string; source: string; manifest: Manifest },
    opts: PluginHostOptions,
  ): Promise<PluginHost> {
    const host = new PluginHost(renderer, artifact.manifest, artifact.version, opts);
    await host.load(artifact.source);
    return host;
  }

  private async load(source: string): Promise<void> {
    let mod: GeneratedComponentModule;
    try {
      mod = await this.opts.load(source);
    } catch (err) {
      this.crash("load", err);
      return;
    }
    const factory = mod.component ?? mod.default;
    if (typeof factory !== "function") {
      this.crash("load", new Error("component module exports no `component` factory"));
      return;
    }
    this.run(factory);
  }

  // Run the factory under the mount-phase try/catch, then arm frame-level supervision. The container
  // the factory builds into is the host's root: a returned renderable is added to it; a factory that
  // builds into the container directly and returns void is equally fine.
  private run(factory: ComponentFactory): void {
    const componentHost: ComponentHost = {
      ctx: this.renderer,
      container: this.root,
      emit: (name, payload) => this.emit(name, payload),
      props: Object.freeze(this.opts.props ?? {}),
      onFrame: (tick) => {
        this.tick = tick;
        // The live-loop request rides ON REGISTRATION (not only post-factory): a component that
        // registers its tick asynchronously (a timer, an event handler) would otherwise freeze at
        // frame 0 — the post-run check saw no tick and never started the loop (adversarial-review
        // finding on the frozen-animation fix). Idempotent via the `live` latch; a floored host
        // never re-requests, and neither does a DESTROYED one (a stray timer firing after the
        // learner moved on would otherwise leak a live request with no paired dropLive).
        if (!this.live && !this.floored && !this.destroyed) {
          this.renderer.requestLive();
          this.live = true;
        }
      },
    };
    try {
      const produced = factory(componentHost);
      if (produced && produced !== this.root) this.root.add(produced);
    } catch (err) {
      this.crash("mount", err);
      return;
    }
    // Frame-level supervision: a component that mounted cleanly can still throw on a later frame (an
    // animation tick the component registered via host.onFrame). opentui drives one frame callback
    // per frame; this is the live analogue of the test's renderOnce. The component's own per-frame
    // work runs INSIDE this guard, so a synchronous throw there lands on the Floor within the same
    // frame instead of escaping into the render loop. Always registered (even for a static component)
    // so a component that only later misbehaves is still supervised; the no-op case costs a flag check.
    this.frameCallback = async () => {
      if (this.floored || !this.tick) return;
      try {
        this.frame += 1;
        this.tick(this.frame);
      } catch (err) {
        this.crash("render", err);
      }
    };
    this.renderer.setFrameCallback(this.frameCallback);
    // The live-loop request itself is made inside the onFrame registration above (covering both a
    // synchronous registration during the factory and a late one from a timer/event); static
    // components never register, so they cost no loop. dropLive is paired in crash() and destroy().
  }

  // The emit seam (v0.3 prereqs §2 attribution). A declared event name → renderer-attributed: it
  // goes to the sink (which the caller turns into a Dispatch emitEvent). An undeclared name → dropped
  // at the seam, the accident counter incremented, and logged. This is accident telemetry, not a
  // security check (ADR-0006): a component cannot emit an event it did not declare, so a typo or a
  // stray emission cannot masquerade as a real one — it is counted, never forwarded.
  private emit(name: string, payload: unknown): void {
    if (!this.declared.has(name)) {
      this.undeclaredEvents += 1;
      console.warn(
        `[PluginHost] component ${this.manifest.name}@${this.version} emitted undeclared event "${name}" (dropped)`,
      );
      return;
    }
    this.opts.sink({ name, payload });
  }

  // Replace the component with the Floor within one frame and report the crash exactly once. The
  // Floor is built mechanically from manifest.description (ADR-0007) — no model, no async — so the
  // swap is synchronous and the pane is never empty between the crash and the Floor. The frame
  // callback is removed so a wedged per-frame component cannot re-enter; the latch makes `report`
  // fire once even if a queued frame callback still runs before removal takes effect.
  private crash(phase: ComponentCrash["phase"], err: unknown): void {
    if (this.floored) return;
    this.floored = true;
    if (this.frameCallback) {
      this.renderer.removeFrameCallback(this.frameCallback);
      this.frameCallback = undefined;
    }
    if (this.live) {
      this.renderer.dropLive();
      this.live = false;
    }
    for (const child of this.root.getChildren()) this.root.remove(child.id);
    this.root.add(floorCard(this.renderer, this.manifest.description));
    this.renderer.requestRender();
    this.opts.report({
      handle: this.opts.handle,
      name: this.manifest.name,
      version: this.version,
      phase,
      traceback: tracebackOf(err),
    });
  }

  // Whether the component has been floored — the test asserts the swap happened within one frame.
  isFloored(): boolean {
    return this.floored;
  }

  // Tear down: remove the frame callback (if still armed) and destroy the pane. Idempotent.
  destroy(): void {
    this.destroyed = true;
    if (this.frameCallback) {
      this.renderer.removeFrameCallback(this.frameCallback);
      this.frameCallback = undefined;
    }
    if (this.live) {
      this.renderer.dropLive();
      this.live = false;
    }
    this.root.destroyRecursively();
  }
}

// The Floor (CONTEXT: Floor) — the plain placeholder that instantly replaces a crashed component,
// built from the component's own one-sentence description (manifest.description is the Floor's
// source text, ADR-0007). A bordered card mirroring the output/scene-floor prefab style, so a
// crashed pane reads as a deliberate placeholder, never a blank hole or a stack trace in the
// learner's face (the traceback goes to the agent via the report, not the screen).
export function floorCard(ctx: RenderContext, description: string): BoxRenderable {
  const root = new BoxRenderable(ctx, {
    id: "component-floor",
    border: true,
    borderColor: theme.border,
    title: "(component unavailable)",
    titleColor: theme.muted,
    flexDirection: "column",
    width: "100%",
    paddingLeft: 1,
    paddingRight: 1,
  });
  const chunks: TextChunk[] = [fg(theme.text)(description)];
  root.add(new TextRenderable(ctx, { wrapMode: "word", content: { chunks } as StyledText }));
  return root;
}

function tracebackOf(err: unknown): string {
  if (err instanceof Error) return err.stack ?? `${err.name}: ${err.message}`;
  return String(err);
}

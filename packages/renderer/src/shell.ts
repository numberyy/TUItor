import {
  BoxRenderable,
  type CliRenderer,
  decodePasteBytes,
  type PasteEvent,
  type Renderable,
  ScrollBoxRenderable,
} from "@opentui/core";
import { Placement, type Scene } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { type Confirm, PasteGuard } from "./pasteTaint";
import type { PrefabDef } from "./prefab";
import { mountScene, type SceneGate } from "./scene";

// The app shell (roadmap 01; plans/03 §1): a transcript-shaped floor with a pinned footer.
// opentui's split-footer screen mode keeps real terminal scrollback above a pinned region
// — the conversation scrolls in native scrollback while the status bar stays put. That API
// is weeks old upstream, so the shell takes one flag (`screenMode`) that drops to the
// boring, robust alternate-screen mode (the whole UI in one buffer, no native scrollback),
// keeping the fallback one config flag away (a standing watch item, cross-cutting §watch).
//
// Inside either mode the layout is the same column: a sticky-to-bottom ScrollBox transcript
// (where `flow` Artifacts land as blocks) over a pinned footer (where `pinned` Artifacts —
// the status bar — sit). `overlay` and `focus` placements are in the schema but their
// rendering is deferred to v0.3 (roadmap 01); the shell refuses them plainly for now.

export type ShellMode = "split-footer" | "alternate-screen";

export type ShellOptions = {
  mode?: ShellMode;
  footerHeight?: number;
  // Paste-taint confirm (roadmap 01; ADR-0020). When provided, the shell wires the terminal's
  // bracketed-paste stream through the PasteGuard: a large paste asks this confirm, and only a
  // "yes" taints the session through Dispatch. Injected so it is unit-testable with no terminal
  // (the live renderer passes a one-key overlay confirm). Absent → paste guarding is not wired
  // (e.g. the playback/test shell with no real stdin).
  onPaste?: Confirm;
  // Session recording (v0.2; asciinema). Recording is a renderer-side passive tee wired at
  // renderer construction (recording.ts teeStream over CliRendererConfig.stdout), so the Shell
  // itself does not own the stream wrap; this flag is the documented OFF switch the construction
  // site reads (`record === false` → no recorder is attached). Default-on lives at the call site,
  // not here, so a test/playback Shell with no real stdout is never recorded.
  record?: boolean;
};

export class Shell {
  readonly transcript: ScrollBoxRenderable;
  readonly footer: BoxRenderable;
  private readonly mounted = new Map<string, Renderable>();
  private readonly pasteGuard?: PasteGuard;

  constructor(
    private readonly renderer: CliRenderer,
    private readonly client: DispatchClient,
    options: ShellOptions = {},
  ) {
    const mode: ShellMode = options.mode ?? "split-footer";
    const footerHeight = options.footerHeight ?? 1;
    // Drive the real renderer into the chosen mode. In split-footer the footer height is the
    // pinned region the daemon-attached renderer reserves; in alternate-screen everything
    // lives in one buffer and the footer is just the bottom row of our own column.
    renderer.screenMode = mode === "split-footer" ? "split-footer" : "alternate-screen";
    if (mode === "split-footer") renderer.footerHeight = footerHeight;

    const root = new BoxRenderable(renderer, {
      id: "shell-root",
      flexDirection: "column",
      width: "100%",
      height: "100%",
    });
    // Top-aligned with sticky scroll: blocks fill the floor from the top and the view
    // follows new content as it grows. (opentui's `stickyStart: "bottom"` pushes short
    // content out of view — a weeks-old-API rough edge, cross-cutting §watch — so the
    // transcript keeps the boring, correct top alignment.)
    this.transcript = new ScrollBoxRenderable(renderer, {
      id: "transcript",
      flexGrow: 1,
      width: "100%",
      stickyScroll: true,
      scrollY: true,
    });
    this.footer = new BoxRenderable(renderer, {
      id: "footer",
      width: "100%",
      height: footerHeight,
      flexShrink: 0,
    });
    root.add(this.transcript);
    root.add(this.footer);
    renderer.root.add(root);

    // Wire the bracketed-paste stream to the taint guard. opentui frames each paste into a
    // PasteEvent off the renderer's keyInput; we accumulate its bytes and flush so the guard
    // measures the whole paste (a chunk-split paste is measured as one buffer, never per
    // fragment). The Dispatch taint call lives in the guard; the shell only feeds it bytes.
    if (options.onPaste) {
      this.pasteGuard = new PasteGuard(this.client, options.onPaste);
      renderer.keyInput.on("paste", (e: PasteEvent) => {
        this.pasteGuard?.append(decodePasteBytes(e.bytes));
        void this.pasteGuard?.flush();
      });
    }
  }

  // Mount an Artifact via its Prefab into the placement region. `flow` appends to the
  // transcript floor; `pinned` replaces the footer's content (one pinned status bar at a
  // time in v0.1). `overlay`/`focus` are schema-valid but render-deferred — mounting one is
  // refused plainly (the degradation ladder lands somewhere useful, never a crash).
  mount<P>(
    def: PrefabDef<P>,
    props: P,
    placement: Placement = "flow",
  ): { id: string; renderable: Renderable } {
    Placement.parse(placement);
    const renderable = def.mount({ ctx: this.renderer, props, client: this.client });
    if (placement === "flow") {
      this.transcript.add(renderable);
    } else if (placement === "pinned") {
      for (const child of this.footer.getChildren()) this.footer.remove(child.id);
      this.footer.add(renderable);
    } else {
      renderable.destroyRecursively();
      throw new Error(`placement ${placement} is render-deferred in v0.1`);
    }
    this.mounted.set(renderable.id, renderable);
    return { id: renderable.id, renderable };
  }

  // Mount a `scene` Artifact live: a SceneRenderable whose step advances round-trip through
  // Dispatch (the daemon enforces the gate, ADR-0005). Invariant: a gated Scene MUST carry a
  // SceneGate here — mounting one without it would silently fold past its gates (the renderer-
  // local replay path, scene.ts mountScene), a pedagogy-in-protocol hole in a live mount, so it
  // throws. That no-gate path is for deterministic replay/test fixtures only and is unreachable
  // from the live shell by construction.
  mountScene(
    scene: Scene,
    gate?: SceneGate,
    restoreStep?: number,
    placement: Placement = "flow",
  ): { id: string; renderable: Renderable } {
    Placement.parse(placement);
    if (placement !== "flow" && placement !== "pinned") {
      throw new Error(`placement ${placement} is render-deferred in v0.1`);
    }
    if (!gate && (scene.steps ?? []).some((s) => s.gate)) {
      throw new Error("a gated Scene must be mounted with a SceneGate (no live un-gated walk)");
    }
    const renderable = mountScene(this.renderer, scene, gate, restoreStep);
    if (placement === "pinned") {
      for (const child of this.footer.getChildren()) this.footer.remove(child.id);
      this.footer.add(renderable);
    } else {
      this.transcript.add(renderable);
    }
    this.mounted.set(renderable.id, renderable);
    return { id: renderable.id, renderable };
  }

  // Focus a mounted Artifact so its key handling receives input. The transcript's most
  // recent interactive block is the natural focus target; the driver/host decides when.
  focus(id: string): void {
    const r = this.mounted.get(id);
    if (r) r.focus();
  }

  unmount(id: string): void {
    const r = this.mounted.get(id);
    if (!r) return;
    r.destroyRecursively();
    this.mounted.delete(id);
  }
}

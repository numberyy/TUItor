import {
  BoxRenderable,
  type OptimizedBuffer,
  type RenderContext,
  type RendererHandle,
  RGBA,
  resolveRenderLib,
  type TerminalCapabilities,
} from "@opentui/core";
import type { ChartNode } from "@tuitor/schemas";
import { plotChartRgba } from "./graphics";
import { theme } from "./theme";

// TRACK B — CAGED KITTY SPIKE (ADR-0028), OFF BY DEFAULT. Its only job is to let the owner judge
// real-image fidelity in a real kitty/Ghostty terminal. It MUST NOT affect the default path or any
// test: the gate is dead unless TUITOR_KITTY_IMAGES=1 AND the caps say kitty/Ghostty AND no
// multiplexer, so in every test and the default app scene.ts falls straight through to Track A.
//
// It paints once via the kitty graphics protocol (f=32 RAW RGBA, no PNG dep) through opentui's PUBLIC
// raw-write seam — `resolveRenderLib().writeOut(rendererPtr, …)` — and deletes the image on unmount.
// Static placement, flicker acceptable: there is NO post-flush per-frame hook to re-blit after each
// diff (exactly the limitation ADR-0028 documents), so the spike does not chase damage. See the
// verdict skeleton docs/scratchpad/2026-06-16-kitty-image-spike-verdict.md.

const MARKER = "(kitty image)";
const PX_PER_CELL = 6; // a denser plot than the block-art tiers, purely for the fidelity judgement
const PLOT_W = 32; // same cell footprint as the raster node, so toggling the flag never reflows the scene
const PLOT_H = 4;

// The single injectable write seam: defaults to opentui's public native writeOut. A unit test swaps in
// a spy via __setWriteOutForTest, so the spike is asserted on its EMITTED BYTES without a real terminal.
let kittyWriter = (handle: RendererHandle, bytes: string): void => {
  resolveRenderLib().writeOut(handle, bytes);
};

export function __setWriteOutForTest(fn: (handle: RendererHandle, bytes: string) => void): void {
  kittyWriter = fn;
}

// The 4-part gate — ALL must hold, else the caller falls through to Track A: the env flag is set, the
// terminal natively advertises kitty graphics, its name is kitty/Ghostty, and there is no multiplexer
// (tmux passthrough is explicitly out of scope for the spike).
export function kittySpikeEnabled(caps: TerminalCapabilities | null | undefined): boolean {
  return (
    process.env.TUITOR_KITTY_IMAGES === "1" &&
    caps?.kitty_graphics === true &&
    /kitty|ghostty/i.test(caps.terminal?.name ?? "") &&
    caps.multiplexer === "none"
  );
}

let nextImageId = 1;

// `handle` is the renderer's native pointer, threaded in explicitly because it lives ONLY on the
// CliRenderer, never on RenderContext (the type the scene tree carries). The caller reads it off the
// renderer and passes it here, the same way it injects the write seam — so the spike never has to
// guess it off `this.ctx` (which would be undefined whenever ctx is not the CliRenderer).
export function tryKittyChart(
  ctx: RenderContext,
  node: ChartNode,
  handle: RendererHandle,
): KittyImageRenderable | null {
  if (!kittySpikeEnabled(ctx.capabilities)) return null;
  return new KittyImageRenderable(ctx, node, handle);
}

const ESC = "\x1b";
const APC_END = `${ESC}\\`;

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] ?? 0);
  return btoa(binary);
}

// A chart hosted as a real kitty image. Same footprint as the raster node (header rows + PLOT_H), so
// flipping the flag never reflows the scene. On the first paint it moves the cursor to the node origin
// and transmits the RGBA via chunked APC escapes; it also draws the header + a "(kitty image)" marker
// through normal cells so the node is non-empty even if the terminal ignores the APC. On unmount it
// deletes the image by id.
export class KittyImageRenderable extends BoxRenderable {
  private readonly node: ChartNode;
  private readonly header: string[];
  private readonly imageId: number;
  // The renderer's native handle, captured at construction (it lives on the CliRenderer, not on the
  // RenderContext the tree carries), so every write targets the real output stream.
  private readonly handle: RendererHandle;
  private painted = false;

  constructor(ctx: RenderContext, node: ChartNode, handle: RendererHandle) {
    const header = [`${node.kind} chart`, MARKER];
    super(ctx, {
      id: `chart-kitty-${node.id}`,
      width: PLOT_W,
      height: header.length + PLOT_H,
      flexShrink: 0,
    });
    this.node = node;
    this.header = header;
    this.handle = handle;
    this.imageId = nextImageId++;
  }

  protected renderSelf(buffer: OptimizedBuffer): void {
    const muted = RGBA.fromHex(theme.muted);
    this.header.forEach((line, i) => {
      buffer.drawText(line, this.x, this.y + i, muted);
    });
    if (this.painted) return;
    this.painted = true;
    this.transmit();
  }

  private transmit(): void {
    const wpx = PLOT_W * PX_PER_CELL;
    const hpx = PLOT_H * PX_PER_CELL;
    const { rgba } = plotChartRgba(this.node, wpx, hpx);
    const cols = PLOT_W;
    const rows = PLOT_H;
    // Position the image at the node's absolute origin (1-based), then emit the chunked APC.
    let out = `${ESC}[${this.y + this.header.length + 1};${this.x + 1}H`;
    const b64 = base64(rgba);
    const CHUNK = 4096;
    const total = Math.ceil(b64.length / CHUNK) || 1;
    for (let i = 0; i < total; i++) {
      const part = b64.slice(i * CHUNK, (i + 1) * CHUNK);
      const more = i < total - 1 ? 1 : 0;
      // Metadata (a=T,f=32,…,i=id) rides ONLY the first chunk; later chunks carry just m=<1|0>.
      const meta =
        i === 0
          ? `a=T,f=32,s=${wpx},v=${hpx},c=${cols},r=${rows},i=${this.imageId},q=2,m=${more}`
          : `m=${more}`;
      out += `${ESC}_G${meta};${part}${APC_END}`;
    }
    kittyWriter(this.handle, out);
  }

  protected destroySelf(): void {
    kittyWriter(this.handle, `${ESC}_Ga=d,d=i,i=${this.imageId}${APC_END}`);
    super.destroySelf();
  }
}

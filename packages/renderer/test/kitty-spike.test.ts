import { afterEach, describe, expect, test } from "bun:test";
import type { ChartNode } from "@tuitor/schemas";
import { __setWriteOutForTest, KittyImageRenderable, kittySpikeEnabled } from "../src/kitty-spike";
import { setupRenderer } from "./helpers";

// ESC built from a variable, not a regex literal, so the control-char-in-regex lint stays quiet while
// we still assert the real APC bytes.
const ESC = "";

// TRACK B caged spike (ADR-0028): exercise the kitty graphics-protocol emission WITHOUT a real
// terminal. We inject the writeOut seam with a spy and assert on the EMITTED BYTES — never pixels.
// The default-path tests are untouched because the env flag is unset there; here we set it and
// restore it in afterEach so nothing leaks to the rest of the suite.

const NODE: ChartNode = {
  type: "chart",
  id: "k",
  kind: "line",
  series: [{ name: "loss", points: [10, 7, 5, 4, 3.2, 2.8, 2.5, 2.4] }],
};

function kittyCaps(over?: { name?: string; multiplexer?: "none" | "tmux" }) {
  return {
    kitty_keyboard: false,
    kitty_graphics: true,
    rgb: true,
    ansi256: false,
    unicode: "unicode" as const,
    sgr_pixels: false,
    color_scheme_updates: false,
    explicit_width: false,
    scaled_text: false,
    sixel: false,
    focus_tracking: false,
    sync: false,
    bracketed_paste: false,
    hyperlinks: false,
    osc52: false,
    notifications: false,
    explicit_cursor_positioning: false,
    remote: false,
    multiplexer: over?.multiplexer ?? "none",
    terminal: { name: over?.name ?? "kitty", version: "", from_xtversion: false },
  };
}

afterEach(() => {
  delete process.env.TUITOR_KITTY_IMAGES;
  __setWriteOutForTest((_h, _b) => {
    throw new Error("writeOut not stubbed");
  });
});

describe("kittySpikeEnabled — the 4-part gate", () => {
  test("false when the env flag is unset, even with kitty caps", () => {
    delete process.env.TUITOR_KITTY_IMAGES;
    expect(kittySpikeEnabled(kittyCaps())).toBe(false);
  });

  test("true only with env=1 AND kitty_graphics AND kitty/ghostty name AND multiplexer none", () => {
    process.env.TUITOR_KITTY_IMAGES = "1";
    expect(kittySpikeEnabled(kittyCaps())).toBe(true);
    expect(kittySpikeEnabled(kittyCaps({ name: "ghostty" }))).toBe(true);
  });

  test("false when kitty_graphics is off", () => {
    process.env.TUITOR_KITTY_IMAGES = "1";
    expect(kittySpikeEnabled({ ...kittyCaps(), kitty_graphics: false })).toBe(false);
  });

  test("false when the terminal name is not kitty/ghostty", () => {
    process.env.TUITOR_KITTY_IMAGES = "1";
    expect(kittySpikeEnabled(kittyCaps({ name: "xterm" }))).toBe(false);
  });

  test("false inside a multiplexer (tmux passthrough is out of scope)", () => {
    process.env.TUITOR_KITTY_IMAGES = "1";
    expect(kittySpikeEnabled(kittyCaps({ multiplexer: "tmux" }))).toBe(false);
  });

  test("false for null capabilities", () => {
    process.env.TUITOR_KITTY_IMAGES = "1";
    expect(kittySpikeEnabled(null)).toBe(false);
    expect(kittySpikeEnabled(undefined)).toBe(false);
  });
});

describe("KittyImageRenderable — emitted escape bytes", () => {
  test("transmits a well-formed f=32 RAW-RGBA APC and deletes the image on destroy", async () => {
    process.env.TUITOR_KITTY_IMAGES = "1";
    let captured = "";
    const handles: unknown[] = [];
    __setWriteOutForTest((handle, bytes) => {
      handles.push(handle);
      captured += bytes;
    });
    const { renderer, renderOnce } = await setupRenderer(54, 12);
    try {
      const node = new KittyImageRenderable(renderer, NODE, renderer.rendererPtr);
      renderer.root.add(node);
      await renderOnce();

      // The handle threaded into writeOut is the renderer's REAL native pointer, not undefined — this
      // is the regression guard for the spike formerly reading `rendererPtr` off RenderContext (where
      // it does not exist), which silently passed an undefined handle to the real write path.
      expect(handles.length).toBeGreaterThan(0);
      for (const h of handles) {
        expect(h).toBe(renderer.rendererPtr);
        expect(h).toBeDefined();
      }

      // A leading cursor-move to the node's 1-based origin precedes the APC.
      expect(captured).toMatch(new RegExp(`${ESC}\\[\\d+;\\d+H`));
      // First chunk carries the full metadata: transmit+display, raw RGBA, pixel + cell geometry, id.
      expect(captured).toMatch(
        new RegExp(`${ESC}_Ga=T,f=32,s=\\d+,v=\\d+,c=\\d+,r=\\d+,i=\\d+,q=2`),
      );

      // Every APC payload chunk is valid base64 and <=4096 chars; non-final chunks carry m=1, the
      // final m=0; metadata appears on the first chunk only.
      const chunks = [
        ...captured.matchAll(new RegExp(`${ESC}_G([^;]*);([^${ESC}]*)${ESC}\\\\`, "g")),
      ];
      expect(chunks.length).toBeGreaterThan(0);
      chunks.forEach((m, i) => {
        const meta = m[1] ?? "";
        const body = m[2] ?? "";
        expect(body.length).toBeLessThanOrEqual(4096);
        expect(body).toMatch(/^[A-Za-z0-9+/]*={0,2}$/);
        const final = i === chunks.length - 1;
        expect(meta).toContain(`m=${final ? 0 : 1}`);
        if (i === 0) expect(meta).toContain("a=T,f=32");
        else expect(meta).toBe(`m=${final ? 0 : 1}`);
      });

      const before = captured;
      node.destroy();
      const deleted = captured.slice(before.length);
      expect(deleted).toMatch(new RegExp(`${ESC}_Ga=d,d=i,i=\\d+${ESC}\\\\`));
    } finally {
      renderer.destroy();
    }
  });

  test("the node draws the (kitty image) marker so it is non-empty even if the APC is ignored", async () => {
    process.env.TUITOR_KITTY_IMAGES = "1";
    __setWriteOutForTest(() => {});
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(54, 12);
    try {
      renderer.root.add(new KittyImageRenderable(renderer, NODE, renderer.rendererPtr));
      await renderOnce();
      const frame = captureCharFrame();
      expect(frame).toContain("line chart");
      expect(frame).toContain("(kitty image)");
    } finally {
      renderer.destroy();
    }
  });
});

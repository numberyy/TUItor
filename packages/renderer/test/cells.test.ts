import { afterEach, describe, expect, test } from "bun:test";
import { serializeCells } from "../src/cells";
import { markdownPrefab } from "../src/prefabs/markdown";
import { Shell } from "../src/shell";
import { ScriptedClient, setupRenderer } from "./helpers";

// Live-buffer serialization (v0.3 prereqs §3/§7; blocking-ambiguity #1 resolution). serializeCells reads
// the renderer's currentRenderBuffer.getSpanLines() — the same painted-screen source captureCharFrame
// reads, present on the live CliRenderer too — and expands it into the row-major char-cell grid the
// daemon's requestCells round-trip carries. These prove a mounted prefab's cells serialize, that the
// glyphs match the captured char frame, and that an unpainted buffer yields an empty grid (the bless
// render gate's "drew nothing" probe).

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

describe("serializeCells", () => {
  test("a mounted prefab's live grid serializes to a row-major char-cell grid", async () => {
    const setup = await setupRenderer(40, 8);
    disposers.push(() => setup.renderer.destroy());
    const shell = new Shell(setup.renderer, new ScriptedClient(), { mode: "alternate-screen" });
    shell.mount(markdownPrefab, { text: "HELLO" }, "flow");
    await setup.renderOnce();

    const grid = serializeCells(setup.renderer);
    // The grid is rectangular-ish: at least one row, each row an array of {char,fg,bg} cells.
    expect(grid.rows.length).toBeGreaterThan(0);
    const flat = grid.rows.map((row) => row.map((c) => c.char).join("")).join("\n");
    expect(flat).toContain("HELLO");
    // Every cell carries the three required string fields the schema demands.
    const someCell = grid.rows.flat().find((c) => c.char === "H");
    expect(someCell).toBeDefined();
    expect(typeof someCell?.fg).toBe("string");
    expect(someCell?.fg).toMatch(/^#[0-9a-f]{6}$/);
    expect(someCell?.bg).toMatch(/^#[0-9a-f]{6}$/);
  });

  test("the serialized glyphs agree with the captured char frame (same painted source)", async () => {
    const setup = await setupRenderer(40, 8);
    disposers.push(() => setup.renderer.destroy());
    const shell = new Shell(setup.renderer, new ScriptedClient(), { mode: "alternate-screen" });
    shell.mount(markdownPrefab, { text: "AGREES" }, "flow");
    await setup.renderOnce();

    const grid = serializeCells(setup.renderer);
    const fromGrid = grid.rows.map((row) => row.map((c) => c.char).join("")).join("\n");
    expect(fromGrid).toContain("AGREES");
    expect(setup.captureCharFrame()).toContain("AGREES");
  });

  test("an unpainted buffer serializes with no real content (the render gate's 'drew nothing' probe)", async () => {
    const setup = await setupRenderer(20, 4);
    disposers.push(() => setup.renderer.destroy());
    // No mount, no render: the buffer holds only the renderer's empty-cell filler — no printable ASCII.
    // serializeCells never crashes on it; the gate's emptiness check reads it as "drew nothing".
    const grid = serializeCells(setup.renderer);
    const text = grid.rows.map((row) => row.map((c) => c.char).join("")).join("");
    expect(text).not.toMatch(/[A-Za-z0-9]/);
  });
});

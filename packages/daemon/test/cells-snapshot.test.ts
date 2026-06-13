import { describe, expect, test } from "bun:test";
import type { CanvasSnapshot, CellsDetail, DispatchResponse } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { req } from "./helpers";

// The cells-snapshot round-trip (v0.3 prereqs §3/§7). The daemon never sits in the render loop, so it
// cannot capture the live CliRenderer's buffer itself; the renderer serializes its grid and pushes it
// via requestCells, and snapshot(detail:"cells") serves the stored grid back. The default semantic echo
// stays cheap (no cellsDetail). These prove the inverted round-trip: a renderer push then an agent read.

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

function openSession(db: ReturnType<typeof openDb>, session: string) {
  const reg = new Registrar(db, () => 1);
  if (!db.query<{ id: string }, []>("SELECT id FROM tracks WHERE id = 't'").get()) {
    reg.openTrack("t", "Rust", session, false);
  }
  reg.openSession(session, "t", false);
}

function ok(r: DispatchResponse): unknown {
  expect(r.result.outcome).toBe("ok");
  if (r.result.outcome !== "ok") throw new Error("expected ok");
  return r.result.value;
}

const GRID: CellsDetail = {
  rows: [
    [
      { char: "h", fg: "#ffffff", bg: "#000000" },
      { char: "i", fg: "#ffffff", bg: "#000000" },
    ],
  ],
};

describe("cells snapshot round-trip", () => {
  test("the default snapshot is a semantic echo with no cellsDetail", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const snap = ok(d.handle(req("snapshot", {}, 10, "c0", "s"))) as CanvasSnapshot;
    expect(snap.cellsDetail).toBeUndefined();
  });

  test("a cells snapshot before the renderer pushes carries no cellsDetail (honest about the limitation)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const snap = ok(
      d.handle(req("snapshot", { detail: "cells" }, 10, "c0", "s")),
    ) as CanvasSnapshot;
    expect(snap.cellsDetail).toBeUndefined();
  });

  test("the renderer pushes its live grid via requestCells; the next cells snapshot serves it back", () => {
    const { db, d } = mk();
    openSession(db, "s");
    ok(d.handle(req("requestCells", { cells: GRID }, 11, "c1", "s", "renderer")));
    const snap = ok(
      d.handle(req("snapshot", { detail: "cells" }, 12, "c2", "s")),
    ) as CanvasSnapshot;
    expect(snap.cellsDetail).toEqual(GRID);
    // The semantic default still carries none even after a push (cells are opt-in).
    const semantic = ok(d.handle(req("snapshot", {}, 13, "c3", "s"))) as CanvasSnapshot;
    expect(semantic.cellsDetail).toBeUndefined();
  });

  test("a later push replaces the stored grid (only the current screen matters)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    ok(d.handle(req("requestCells", { cells: GRID }, 11, "c1", "s", "renderer")));
    const next: CellsDetail = { rows: [[{ char: "x", fg: "#abcdef", bg: "#123456" }]] };
    ok(d.handle(req("requestCells", { cells: next }, 12, "c2", "s", "renderer")));
    const snap = ok(
      d.handle(req("snapshot", { detail: "cells" }, 13, "c3", "s")),
    ) as CanvasSnapshot;
    expect(snap.cellsDetail).toEqual(next);
  });

  test("cells are per-session: one session's push never leaks into another's snapshot", () => {
    const { db, d } = mk();
    openSession(db, "A");
    openSession(db, "B");
    ok(d.handle(req("requestCells", { cells: GRID }, 11, "c1", "A", "renderer")));
    const snapB = ok(
      d.handle(req("snapshot", { detail: "cells" }, 12, "c2", "B")),
    ) as CanvasSnapshot;
    expect(snapB.cellsDetail).toBeUndefined();
  });

  test("an unknown detail value Refuses cleanly at the params seam", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const r = d.handle(req("snapshot", { detail: "pixels" }, 10, "c0", "s"));
    expect(r.result.outcome).toBe("refusal");
  });
});

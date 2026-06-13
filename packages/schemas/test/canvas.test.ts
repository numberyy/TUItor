import { describe, expect, test } from "bun:test";
import {
  CANVAS_VERSION,
  CanvasSnapshot,
  MANIFEST_VERSION,
  MountArtifact,
  RequestCellsParams,
  SnapshotParams,
} from "@tuitor/schemas";

// Canvas mount/snapshot schema depth (doc 6 §2; v0.3 prereqs §1/§3/§7). The generated_component
// artifact gains source+manifest so PluginHost mounts exactly the reviewed text; snapshot gains a
// `detail` param and a `cellsDetail` response field for the live char-cell grid. Every new field is
// additive — the v0.1 identity-only/semantic shapes still parse.

function makeManifest(): unknown {
  return {
    manifestVersion: MANIFEST_VERSION,
    name: "counter",
    version: "1.0.0",
    description: "A button that counts clicks.",
    propsSchema: { type: "object" },
    events: [{ name: "clicked", payloadSchema: { type: "object" } }],
    capabilities: ["none"],
    provenance: { sessionId: "s1", tainted: false },
  };
}

describe("MountArtifact.generated_component — source + manifest (v0.3 §1)", () => {
  test("the v0.1 identity-only shape still parses (the new fields are optional)", () => {
    const artifact = MountArtifact.parse({
      kind: "generated_component",
      name: "counter",
      version: "1.0.0",
    });
    expect(MountArtifact.parse(artifact)).toEqual(artifact);
  });

  test("a generated_component carrying source + manifest round-trips", () => {
    const artifact = MountArtifact.parse({
      kind: "generated_component",
      name: "counter",
      version: "1.0.0",
      source: "export default function Counter() { return null; }",
      manifest: makeManifest(),
    });
    expect(MountArtifact.parse(artifact)).toEqual(artifact);
  });

  test("a malformed embedded manifest is refused", () => {
    const artifact = {
      kind: "generated_component",
      name: "counter",
      version: "1.0.0",
      source: "x",
      manifest: { manifestVersion: 1, name: "counter" },
    };
    expect(MountArtifact.safeParse(artifact).success).toBe(false);
  });

  test("name + version stay required on the kind", () => {
    expect(MountArtifact.safeParse({ kind: "generated_component", source: "x" }).success).toBe(
      false,
    );
  });
});

describe("snapshot detail param (v0.3 §3/§7)", () => {
  test("an empty params object means the default semantic snapshot", () => {
    expect(SnapshotParams.parse({})).toEqual({});
  });

  test("detail: cells parses", () => {
    expect(SnapshotParams.parse({ detail: "cells" })).toEqual({ detail: "cells" });
  });

  test("an unknown detail value is refused (the enum is closed)", () => {
    expect(SnapshotParams.safeParse({ detail: "pixels" }).success).toBe(false);
  });
});

describe("CanvasSnapshot.cellsDetail — the live grid (v0.3 §3)", () => {
  test("a semantic snapshot with no cellsDetail still parses (additive)", () => {
    const snap = CanvasSnapshot.parse({ version: CANVAS_VERSION, session: "s1", mounts: [] });
    expect(CanvasSnapshot.parse(snap)).toEqual(snap);
  });

  test("a cells snapshot carries the row-major char grid", () => {
    const snap = CanvasSnapshot.parse({
      version: CANVAS_VERSION,
      session: "s1",
      mounts: [],
      cellsDetail: {
        rows: [
          [
            { char: "h", fg: "#fff", bg: "#000" },
            { char: "i", fg: "#fff", bg: "#000" },
          ],
        ],
      },
    });
    expect(CanvasSnapshot.parse(snap)).toEqual(snap);
  });

  test("a cell missing a color is refused (all three are required)", () => {
    const snap = {
      version: CANVAS_VERSION,
      session: "s1",
      mounts: [],
      cellsDetail: { rows: [[{ char: "h", fg: "#fff" }]] },
    };
    expect(CanvasSnapshot.safeParse(snap).success).toBe(false);
  });
});

describe("RequestCellsParams — the renderer→daemon cells round-trip (v0.3 §3/§7)", () => {
  test("carries the serialized live grid the renderer pushes in", () => {
    const params = RequestCellsParams.parse({
      cells: { rows: [[{ char: "h", fg: "#fff", bg: "#000" }]] },
    });
    expect(RequestCellsParams.parse(params)).toEqual(params);
  });

  test("a malformed grid is refused at the seam", () => {
    expect(RequestCellsParams.safeParse({ cells: { rows: [[{ char: "h" }]] } }).success).toBe(
      false,
    );
  });
});

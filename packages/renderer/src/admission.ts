import type { CliRenderer } from "@opentui/core";
import { type AdmissionResult, boundaryFor, exampleProps } from "@tuitor/daemon";
import type { CellsDetail, Manifest } from "@tuitor/schemas";
import { serializeCells } from "./cells";
import { type GeneratedComponentModule, PluginHost } from "./plugin-host";

// Renderer-side admission runner (M2; v0.3 prereqs §1/§2). The bless-pipeline gates are RENDER-DEPENDENT
// — they offscreen-mount the component and watch what it draws and emits — which the daemon cannot do
// (it never sits in the render loop, architecture invariant). So in a LIVE session the renderer runs the
// gates here, through the very PluginHost that mounts the component, and submits the verdict to the
// daemon via recordAdmission; `tuitor bless` then verifies that stored verdict without needing a renderer.
//
// This mirrors the daemon's runAdmissionGates sequence (component-admission.ts), but async because the
// PluginHost load/mount is async. The two share exampleProps/boundaryFor (exported from the daemon) so
// the example/boundary values never drift between the synchronous test-driver path and this live path.
//
// Gate coverage, honestly:
//   1. Render snapshot — offscreen-mount with example props; a crash or an empty grid rejects. The
//      cells grid is the bless thumbnail.
//   2. Functional check — drives manifest.admissionTest. The PluginHost capability surface is emit-OUT
//      only (no inbound-event seam exists in v0.3), so a component declaring an admissionTest cannot be
//      driven here yet: it is rejected with a clear message rather than silently passed (a render-only
//      component with no admissionTest passes the functional gate trivially, the common case).
//   3. Props-schema exercise — re-render each required field with a boundary value; a crash rejects.
//
// Undeclared emissions during a render are caught by the PluginHost itself (undeclaredEvents counter),
// so a component that emits an event it never declared fails the render gate here too.

export type Admission = { result: AdmissionResult; snapshot?: CellsDetail };

// Mount the component offscreen once with the given props and report whether it crashed, what it drew
// (the serialized cells grid), and how many undeclared emissions it leaked. The host is destroyed after
// so each gate render is isolated. The renderer must have rendered at least once for the grid to paint.
async function renderOnce(
  renderer: CliRenderer,
  component: { name: string; version: string; source: string; manifest: Manifest },
  props: Record<string, unknown>,
  load: (source: string) => Promise<GeneratedComponentModule>,
): Promise<{ crashed: boolean; cells: CellsDetail; undeclared: number }> {
  const host = await PluginHost.mount(renderer, component, {
    handle: `admit-${component.name}@${component.version}`,
    props,
    sink: () => {},
    report: () => {},
    load,
  });
  renderer.root.add(host.root);
  // One synchronous paint so the offscreen grid exists before we serialize it.
  renderer.requestRender();
  const crashed = host.isFloored();
  const undeclared = host.undeclaredEvents;
  const cells = serializeCells(renderer);
  host.destroy();
  return { crashed, cells, undeclared };
}

// Whether a serialized grid drew anything (the render gate's emptiness probe — an all-whitespace grid is
// a component that drew nothing, which rejects).
function isEmptyGrid(cells: CellsDetail): boolean {
  return cells.rows.every((row) => row.every((c) => c.char.trim() === ""));
}

// Run the admission gates against a component in the live renderer (M2). Returns the pass/fail verdict
// and, on a render that drew something, the cells thumbnail. The `load` seam is the PluginHost loader
// (a real dynamic import in production; a fixture module in tests), injected so this is testable with no
// on-disk module. Never throws — a crash is a failing verdict, never an exception out of the gate runner.
export async function admitComponent(
  renderer: CliRenderer,
  component: { name: string; version: string; source: string; manifest: Manifest },
  load: (source: string) => Promise<GeneratedComponentModule>,
): Promise<Admission> {
  const manifest = component.manifest;

  // Gate 1 — render snapshot.
  const rendered = await renderOnce(renderer, component, exampleProps(manifest), load);
  if (rendered.crashed) {
    return { result: { passed: false, detail: "render: component crashed on mount" } };
  }
  if (isEmptyGrid(rendered.cells)) {
    return { result: { passed: false, detail: "render: component drew an empty grid" } };
  }
  if (rendered.undeclared > 0) {
    return { result: { passed: false, detail: "render: component emitted an undeclared event" } };
  }
  const snapshot = rendered.cells;

  // Gate 2 — functional check. The PluginHost has no inbound-event seam in v0.3, so an admissionTest
  // cannot be driven here; reject honestly rather than silently pass. A render-only component (no
  // admissionTest) passes trivially.
  if ((manifest.admissionTest?.interactions.length ?? 0) > 0) {
    return {
      result: {
        passed: false,
        detail:
          "functional: admissionTest interactions cannot be driven yet (no inbound-event seam in v0.3); a render-only component (no admissionTest) is required to bless",
      },
      snapshot,
    };
  }

  // Gate 3 — props-schema boundary exercise: every required field hit with a boundary value.
  const schema = manifest.propsSchema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  for (const field of schema.required ?? []) {
    const props = { ...exampleProps(manifest), [field]: boundaryFor(schema.properties?.[field]) };
    const r = await renderOnce(renderer, component, props, load);
    if (r.crashed) {
      return {
        result: { passed: false, detail: `props: crashed on boundary value for '${field}'` },
        snapshot,
      };
    }
  }

  return { result: { passed: true }, snapshot };
}

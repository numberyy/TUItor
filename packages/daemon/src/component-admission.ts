import type { AdmissionInteraction, Manifest } from "@tuitor/schemas";

// The bless-pipeline admission gate (v0.3 prereqs §1; ADR-0019). Three sequential checks, ALL must
// pass before a human may bless a component — bless-time review is the load-bearing review, so the
// pipeline must be designed knowing nothing re-reviews the code at mount (only props are supplied):
//   1. Render snapshot — offscreen-mount with example/synthetic props; snapshot(detail:"cells") is
//      the bless thumbnail. A crash or an empty grid rejects.
//   2. Functional check — drive manifest.admissionTest's scripted interactions; an UNDECLARED
//      emission is a hard reject. No admissionTest trivially passes (render-only).
//   3. Props-schema exercise — hit every required propsSchema field with a boundary value; a crash
//      rejects.
// The daemon owns the policy/sequence here; the actual offscreen render + event drive crosses a
// renderer round-trip in the live system (the PluginHost step). That render is injected behind the
// AdmissionDriver seam, exactly like the agent-spawn seam: the real driver round-trips to the
// renderer, and tests stand a deterministic SCRIPTED/FIXTURE Generated Component in its place
// (mirroring the scripted-agent pattern), so the whole gate is testable zero-token.

// One offscreen render of the component under admission. `props` is the synthetic invocation; the
// driver returns the cell grid the component produced or marks a crash. `emitted` is every event the
// component emitted during this render (so the functional check can see undeclared emissions even
// from a pure render). An empty grid is a render the gate rejects (the component drew nothing).
export type AdmissionRender = {
  crashed: boolean;
  // The flattened cell glyphs the offscreen mount produced — empty (or whitespace-only) means the
  // component rendered nothing, which the render gate rejects. The cells thumbnail itself is the
  // serialized grid the driver returns separately; this is the gate's emptiness probe.
  cells: string;
  emitted: string[];
};

// The offscreen-render seam (v0.3 prereqs §1/§2). `render` mounts the component with props and
// returns what it drew + emitted; `interact` feeds the component one admissionTest interaction and
// returns the events it emitted in response. Both are pure functions of (source, manifest, input) so
// a fixture driver replays byte-stably. The real driver is the renderer round-trip; the test driver
// is a scripted component module. The gate never executes the component itself — the driver does,
// behind this seam, so the daemon stays out of the render loop (architecture invariant).
export type AdmissionDriver = {
  render: (source: string, manifest: Manifest, props: Record<string, unknown>) => AdmissionRender;
  interact: (
    source: string,
    manifest: Manifest,
    interaction: AdmissionInteraction,
  ) => { crashed: boolean; emitted: string[] };
};

export type AdmissionResult = { passed: true } | { passed: false; detail: string };

// A boundary value for one JSON-Schema property type, used by the props-schema exercise to hit each
// required field with something a hand-written component is most likely to choke on. Data only — the
// schema is carried as JSON Schema (not Zod), so this reads the declared `type` and picks an edge.
export function boundaryFor(propSchema: unknown): unknown {
  const t = (propSchema as { type?: string } | undefined)?.type;
  switch (t) {
    case "string":
      return "";
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
      return {};
    default:
      return null;
  }
}

// Synthetic example props for the render gate: every declared property filled with a benign,
// NON-boundary value of its type (a populated array/object, not the empty ones the props gate uses),
// so the offscreen mount has a full prop set and the render gate's example is distinct from the
// boundary the props-schema gate later probes each field with.
export function exampleProps(manifest: Manifest): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  const schema = manifest.propsSchema as { properties?: Record<string, unknown> };
  for (const [key, ps] of Object.entries(schema.properties ?? {})) {
    const t = (ps as { type?: string }).type;
    props[key] =
      t === "string"
        ? "x"
        : t === "number" || t === "integer"
          ? 1
          : t === "boolean"
            ? true
            : t === "array"
              ? [1]
              : t === "object"
                ? { k: 1 }
                : null;
  }
  return props;
}

// Run the three gates in order; the first failure short-circuits with the gate name in `detail` (the
// audit row records it). The declared-event set is computed once so both the functional check and the
// render gate can reject an undeclared emission. Returns pass/fail; the caller writes the audit row
// and (on pass + human review) promotes to blessed.
export function runAdmissionGates(
  source: string,
  manifest: Manifest,
  driver: AdmissionDriver,
): AdmissionResult {
  const declared = new Set(manifest.events.map((e) => e.name));

  // Gate 1 — render snapshot.
  const rendered = driver.render(source, manifest, exampleProps(manifest));
  if (rendered.crashed) return { passed: false, detail: "render: component crashed on mount" };
  if (rendered.cells.trim() === "")
    return { passed: false, detail: "render: component drew an empty grid" };
  const undeclaredOnRender = rendered.emitted.find((e) => !declared.has(e));
  if (undeclaredOnRender)
    return { passed: false, detail: `render: undeclared event '${undeclaredOnRender}'` };

  // Gate 2 — functional check. No admissionTest => trivially passes (render-only).
  for (const interaction of manifest.admissionTest?.interactions ?? []) {
    const r = driver.interact(source, manifest, interaction);
    if (r.crashed) return { passed: false, detail: `functional: crashed on '${interaction.emit}'` };
    const undeclared = r.emitted.find((e) => !declared.has(e));
    if (undeclared)
      return { passed: false, detail: `functional: undeclared event '${undeclared}'` };
    if (interaction.expectEmit && !r.emitted.includes(interaction.expectEmit))
      return {
        passed: false,
        detail: `functional: '${interaction.emit}' did not emit expected '${interaction.expectEmit}'`,
      };
  }

  // Gate 3 — props-schema boundary exercise: every REQUIRED field hit with a boundary value.
  const schema = manifest.propsSchema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  for (const field of schema.required ?? []) {
    const props = { ...exampleProps(manifest), [field]: boundaryFor(schema.properties?.[field]) };
    const r = driver.render(source, manifest, props);
    if (r.crashed)
      return { passed: false, detail: `props: crashed on boundary value for '${field}'` };
  }

  return { passed: true };
}

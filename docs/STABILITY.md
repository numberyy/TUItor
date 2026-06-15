# Stability & deprecation policy

This is TUItor's promise about its public surfaces: what is frozen, how it may
evolve, and how anything frozen is ever removed. It is the policy the
[`README`](../README.md), the [`CHANGELOG`](../CHANGELOG.md), and every tool
description point at.

The one rule, in a sentence: **a stable surface evolves additively — new tools,
fields, and variants are appended, never repurposed — and nothing stable is ever
removed without a published deprecation cycle.** Everything below is that rule
made precise.

## Stability tiers

Every public surface declares one tier (the schema is
[`StabilityTier`](../packages/schemas/src/stability.ts)):

| Tier | What it means | May it change? |
|---|---|---|
| **experimental** | The surface is still moving while we learn from real use. | Yes — it may change or vanish without a deprecation cycle. Use it knowing that. |
| **stable** | Frozen under the additive-evolution guarantee. | Only additively. Removal requires a completed deprecation cycle (below). |
| **deprecated** | Still works, but scheduled for removal. | It carries a [`Deprecated`](../packages/schemas/src/stability.ts) marker naming its replacement and the version after which it may go. |

A surface graduates `experimental → stable` only on usage evidence, never on
ambition (the roadmap's standing rule). The learner-model MCP surface made that
jump at v1.0.

## The additive-evolution guarantee

For any **stable** surface, a future release may:

- **add** a new tool, a new optional field, or a new variant to a tagged union;
- **widen** what is accepted in a backward-compatible way (a new enum member that
  old callers simply never send).

A future release may **not**, without a deprecation cycle:

- remove or rename a tool, field, or variant;
- repurpose an existing field to mean something new;
- narrow what is accepted (tighten a type so previously-valid input now fails);
- change an output shape a caller already reads.

This is the same discipline the codebase has enforced internally since v0.1 —
**schema-first, every variant tagged, an unknown variant is a refusal not a
crash** — now published as a guarantee third parties may build against. It is why
the schemas carry version literals (`SCENE_VERSION`, `MANIFEST_VERSION`,
`PROTOCOL_VERSION`, …): a reader pins the version it understands, and additions
ride in as optional fields and new union members that older readers ignore.

Two concrete precedents already in the tree, both shipped without breaking a
single prior consumer:

- `Scene.Step.reveal` (the predict-then-reveal marker) and `HeatmapNode.cursor`
  (the "you are here" cell) were added as **optional** fields — `SCENE_VERSION`
  did not move, and every Scene authored before them still parses.
- `CodeTaskBody.activity` was added with **absence reading as the prior default**
  (`fix_this`) — old Items keep their meaning, new ones opt into the new shapes.

## The frozen surfaces

These are **stable** as of v1.0. Each evolves only under the guarantee above.

| Surface | Where it lives | Version handle |
|---|---|---|
| **Learner-model MCP surface** (`get_due_reviews`, `get_learner_profile`, `record_outcome`, `create_review_item`) | `packages/cli/src/mcp.ts` | `MCP_SURFACE_VERSION` (own versioned changelog) |
| **Scene DSL** (the node catalog, steps, gates, JSON-Patch updates) | `packages/schemas/src/scene.ts` | `SCENE_VERSION` |
| **Signal catalog** (the closed list of pedagogical facts the Registrar accepts) | `packages/schemas/src/signal.ts` | rides the Dispatch envelope |
| **Manifest** (per-component descriptor: props schema, declared events, capabilities) | `packages/schemas/src/manifest.ts` | `MANIFEST_VERSION` |
| **Extension manifest** (the install-unit descriptor) and the extension API version range | `packages/schemas/src/extension.ts` | `EXTENSION_MANIFEST_VERSION`, `EXTENSION_API_VERSION` |
| **Dispatch protocol** (the typed request/response envelope every client crosses) | `packages/schemas/src/dispatch.ts` | `PROTOCOL_VERSION` |

The internal mechanics behind these (the daemon's routes, the renderer's prefab
registry, the agent's tools) are *not* a public surface — they may change freely
as long as the surfaces above keep their contract. The line is: **what a third
party codes against is frozen; how we satisfy it is ours.**

### The MCP surface is independently versioned

The learner-model MCP surface carries its own version number,
`MCP_SURFACE_VERSION` (currently `1`), separate from the CLI package version and
from the wire `PROTOCOL_VERSION`. It bumps when a tool is added, a field is added,
or a deprecation cycle completes — **never silently**. Every bump lands in
[`CHANGELOG.md`](../CHANGELOG.md) under a `### MCP surface vN` heading. A host MCP
client reads the surface version off the server (`name: tuitor-learner-model`,
`version: "${MCP_SURFACE_VERSION}.0.0"`) and off each tool's description prefix
(`STABLE (MCP surface v1).`).

## The deprecation policy

Removal is never a surprise. To retire any stable surface:

1. **Mark it.** Attach a [`Deprecated`](../packages/schemas/src/stability.ts)
   marker — `{ deprecated: true, since, removeAfter, replacement?, reason? }`. The
   marker is *data*, not a code change to the surface itself: it does not alter the
   shape, so a deprecated tool or field keeps working exactly as before.
2. **Surface it where the consumer is.** The deprecation is shown at the boundary
   the consumer crosses, not buried in a changelog:
   - a deprecated **MCP tool**'s description begins
     `DEPRECATED (since X, removed after Y; use Z): reason` (see
     `stabilityPrefix` in `mcp.ts`);
   - a deprecated **field** carries the marker in its own input-schema description;
   - the change lands in `CHANGELOG.md` under the surface's heading.
3. **Wait one cycle.** `since` names the version the deprecation was announced;
   `removeAfter` names the version *after* which removal is permitted. At least one
   release must ship carrying the marker before the surface is removed — so any
   consumer who upgraded once saw the warning and had a replacement to migrate to.
4. **Then remove**, and only then, in the release that follows `removeAfter`,
   bumping the surface version and recording the removal in the changelog.

A new, additive successor (the `replacement`) is the migration target: it is added
under the additive guarantee *before* the old one is marked, so there is always
somewhere to go.

### Worked example (the mechanism, unit-tested)

To prove the mechanism end-to-end, here is the full lifecycle of a deprecation on
the MCP surface, exactly as it would ship. This is the *mechanism* — no shipped
release has yet run a real deprecation cycle (every surface entry is currently
`stable`, and the changelog records no deprecation), so the roadmap's exit
criterion "a release exercised the policy cleanly" is not claimed met here; what
is claimed, and tested, is that the machinery works the moment a release needs it.

Suppose a future release renames `record_outcome` to `submit_outcome` for
clarity. Under this policy that is **not** a rename — it is an addition plus a
deprecation:

**Surface v2 (announce).** Add `submit_outcome` (identical input/output) as a new
stable tool, `{ tier: "stable", since: 2 }`, and mark the old one deprecated *in
place* — the entry in `MCP_SURFACE` becomes:

```ts
record_outcome: {
  tier: "deprecated",
  since: 1,
  deprecated: {
    deprecated: true,
    since: "1.0",
    removeAfter: "2.0",
    replacement: "submit_outcome",
    reason: "renamed for clarity",
  },
},
```

`stabilityPrefix` then renders its description as:

```
DEPRECATED (since 1.0, removed after 2.0; use submit_outcome): renamed for clarity
```

`record_outcome` keeps working — its input shape, output shape, and behavior are
byte-identical. Both tools are registered; a host client sees the deprecation at
the tool boundary and migrates. The change lands in the changelog under
`### MCP surface v2`.

**Surface v3 (remove).** In the release *after* `removeAfter` (2.0),
`record_outcome` is dropped from `MCP_SURFACE` and from `buildMcpServer`,
`MCP_SURFACE_VERSION` bumps, and the removal is recorded in the changelog. A
consumer who upgraded any time between v2 and now saw the warning and had
`submit_outcome` waiting.

This round-trip — mark a stable surface deprecated, watch the `DEPRECATED (…)`
prefix appear at the tool boundary, and confirm the *other* tools stay `STABLE`
and untouched — is covered by a regression test
(`packages/cli/test/mcp.test.ts`, "a deprecation marker round-trips into the tool
description"). The *mechanism* is tested, not just written down — the test injects
the marker into a surface override, so it exercises the machinery without a real
release having to deprecate anything yet.

## Versioned changelog contract

Every change to a frozen surface lands in [`CHANGELOG.md`](../CHANGELOG.md):

- the file opens with this policy in one paragraph, linking here;
- the learner-model MCP surface gets a `### MCP surface vN` heading on each of its
  changes, so its independent version line is legible at a glance;
- a deprecation announcement and the later removal are both recorded — a consumer
  can read the changelog and know exactly which version to migrate by.

## Reporting a stability concern

If a release breaks one of these surfaces without a deprecation cycle, that is a
bug — file it with the surface name, the version that broke it, and the
prior-version input that no longer works.

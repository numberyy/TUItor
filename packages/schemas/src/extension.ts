import { z } from "zod";
import { BodyFormat } from "./item";
import type { Manifest } from "./manifest";

// Extension manifest v1 (roadmap 06 "The installed rung"; ADR-0021 capability loader, exercised
// since v0.3). The per-component `Manifest` (manifest.ts) describes ONE artifact and *requests*
// capabilities; this schema is one tier up — the install-unit descriptor a third party ships, which
// *contributes* capabilities (Graders, scene nodes, prefabs, ...). It is data, fully parseable
// without executing any module, exactly like Manifest: the loader reads it, scans the modules, and
// shows the human before any code runs (SECURITY.md: review-is-the-boundary; running `tuitor
// install` is the deliberate trust act that places these caps at the `installed` rung).
//
// FREEZE discipline (roadmap 06 surface freeze, docs/STABILITY.md): every field is additive. New
// contribution kinds and new decl fields APPEND — a field is never repurposed, and an unknown
// `contributes` shape still fails parse. The `api` range is the version handshake the loader
// enforces loudly (never silently): an extension targeting a range the host cannot satisfy is
// refused, it does not partially load.

export const EXTENSION_MANIFEST_VERSION = 1;

// The published extension-API surface version a contribution module binds to (its
// rendererExport/grader callable type, the re-exported frozen schemas). Own version, separate from
// EXTENSION_MANIFEST_VERSION (the manifest shape) and MANIFEST_VERSION (the per-component shape).
export const EXTENSION_API_VERSION = 1;

// One Grader contribution (reuses the P2-C Grader seam, grader.ts). `graderType` is the new variant
// id the daemon's grade() switch routes to (e.g. "regex"); it must NOT collide with a built-in
// GraderType — the loader refuses a shadowing id. `bodyFormats` are the ItemBody formats this
// grader admits (the runtime extends the daemon's in-memory GRADER_FORMATS map; the frozen schema
// enum is untouched). `module` is a path relative to the extension dir; `export` names the pure
// callable (GradeInput → GradeOutcome) that module exposes.
export const ExtensionGraderDecl = z
  .object({
    graderType: z.string().min(1),
    bodyFormats: z.array(BodyFormat).min(1),
    module: z.string().min(1),
    export: z.string().min(1),
  })
  .strict();
export type ExtensionGraderDecl = z.infer<typeof ExtensionGraderDecl>;

// One scene-node contribution (reuses the scene-engine node renderers, scene.ts:renderNode +
// nodeOutline). `type` is the node's `type` discriminant the renderer switch will consult before its
// default throw; `rendererExport` is the render fn, `outlineExport` the degradation floor (an
// extension node with no outline would break the degradation-always-lands invariant, so both are
// required).
export const ExtensionSceneNodeDecl = z
  .object({
    type: z.string().min(1),
    module: z.string().min(1),
    rendererExport: z.string().min(1),
    outlineExport: z.string().min(1),
  })
  .strict();
export type ExtensionSceneNodeDecl = z.infer<typeof ExtensionSceneNodeDecl>;

// One Prefab contribution (reuses the renderer REGISTRY, registry.ts). `propsSchema` is JSON Schema
// carried as data (mirrors Manifest.propsSchema verbatim — data, not Zod source), so the manifest
// stays parseable without executing the module. `interactive` mirrors the registry Entry flag.
export const ExtensionPrefabDecl = z
  .object({
    name: z.string().min(1),
    module: z.string().min(1),
    defExport: z.string().min(1),
    propsSchema: z.record(z.string(), z.unknown()),
    interactive: z.boolean(),
  })
  .strict();
export type ExtensionPrefabDecl = z.infer<typeof ExtensionPrefabDecl>;

// One tool contribution (reuses the AgentPort method surface). Declared at v1; wiring an extension
// tool into the agent loop is post-freeze additive work — the decl is frozen now so the manifest
// shape does not bump when that lands. `paramsSchema` is JSON Schema as data.
export const ExtensionToolDecl = z
  .object({
    method: z.string().min(1),
    description: z.string().min(1),
    paramsSchema: z.record(z.string(), z.unknown()),
    module: z.string().min(1),
    export: z.string().min(1),
  })
  .strict();
export type ExtensionToolDecl = z.infer<typeof ExtensionToolDecl>;

// One theme contribution. `roles` is a name→color map carried as data (the renderer's ThemeRole
// vocabulary keys; values are raw colors the theme defines).
export const ExtensionThemeDecl = z
  .object({
    name: z.string().min(1),
    roles: z.record(z.string(), z.string()),
  })
  .strict();
export type ExtensionThemeDecl = z.infer<typeof ExtensionThemeDecl>;

// One wake-policy contribution (reuses the static wake-policy table, doc 6 §4). `module`/`export`
// name the pure policy callable; declared at v1, the same freeze posture as tools.
export const ExtensionWakePolicyDecl = z
  .object({
    name: z.string().min(1),
    module: z.string().min(1),
    export: z.string().min(1),
  })
  .strict();
export type ExtensionWakePolicyDecl = z.infer<typeof ExtensionWakePolicyDecl>;

// One skill-pack contribution (plans/07 progressive disclosure). Subject expertise lazy-loaded on
// demand: `subject` keys the pack, `module` is the path it loads from. Loaded only when the subject
// is in play — keeps the prompt tiny and the cache warm.
export const ExtensionSkillPackDecl = z
  .object({
    subject: z.string().min(1),
    module: z.string().min(1),
    export: z.string().min(1),
  })
  .strict();
export type ExtensionSkillPackDecl = z.infer<typeof ExtensionSkillPackDecl>;

// The capability contributions. Every field is OPTIONAL and additive — an extension contributes any
// subset; absent means it touches nothing of that kind. The Capability set is DERIVED from which
// fields are present (`contributedCapabilities` below), never stored, so the manifest cannot lie
// about what it touches: that single derivation is the canonical contribution-kind→Capability map
// the loader stamps onto each installed-rung artifact it persists, which is in turn what the
// dispatch rung gate (disallowedCapability) reads off the stored row's Manifest. `.strict()` so an
// unknown contribution kind fails parse rather than loading silently un-gated.
export const ExtensionContributions = z
  .object({
    graders: z.array(ExtensionGraderDecl).optional(),
    sceneNodes: z.array(ExtensionSceneNodeDecl).optional(),
    prefabs: z.array(ExtensionPrefabDecl).optional(),
    tools: z.array(ExtensionToolDecl).optional(),
    themes: z.array(ExtensionThemeDecl).optional(),
    wakePolicies: z.array(ExtensionWakePolicyDecl).optional(),
    skillPacks: z.array(ExtensionSkillPackDecl).optional(),
  })
  .strict();
export type ExtensionContributions = z.infer<typeof ExtensionContributions>;

// The extension-API version range the extension targets. The loader refuses (loudly, never
// silently) an extension whose [min,max] does not overlap the host's EXTENSION_API_VERSION. min ≤
// max is enforced so a malformed range is a parse error, not a runtime surprise.
export const ExtensionApiRange = z
  .object({
    min: z.number().int().nonnegative(),
    max: z.number().int().nonnegative(),
  })
  .strict()
  .refine((r) => r.min <= r.max, { message: "api.min must be <= api.max", path: ["min"] });
export type ExtensionApiRange = z.infer<typeof ExtensionApiRange>;

// The install-unit descriptor (read from <dir>/tuitor.extension.json). manifestVersion is the
// manifest shape's own literal — additive fields never bump it, an unknown variant still fails
// parse. `description` is required and non-empty: it is the human's install-ledger label, shown at
// the `tuitor install` confirmation (the trust act).
export const ExtensionManifest = z
  .object({
    manifestVersion: z.literal(EXTENSION_MANIFEST_VERSION),
    name: z.string().min(1),
    version: z.string().min(1),
    description: z.string().min(1),
    api: ExtensionApiRange,
    contributes: ExtensionContributions,
  })
  .strict();
export type ExtensionManifest = z.infer<typeof ExtensionManifest>;

// Derive the Capability set an extension contributes from which `contributes.*` fields are present.
// This is the ONE source of truth the rung gate (dispatch.ts disallowedCapability) reads — the
// manifest carries no stored capability list it could lie with. Mirrors the manifest.ts Capability
// enum members one-for-one.
export function contributedCapabilities(manifest: ExtensionManifest): Manifest["capabilities"] {
  const caps: Manifest["capabilities"] = [];
  const c = manifest.contributes;
  if (c.tools?.length) caps.push("tools");
  if (c.prefabs?.length) caps.push("prefabs");
  if (c.graders?.length) caps.push("graders");
  if (c.sceneNodes?.length) caps.push("scene-nodes");
  if (c.skillPacks?.length) caps.push("skill-packs");
  if (c.themes?.length) caps.push("themes");
  if (c.wakePolicies?.length) caps.push("wake-policies");
  return caps;
}

// One stored install-ledger row (the daemon's `extensions` table; roadmap 06 loader). Trust lives in
// THIS ledger, not the filesystem: startup re-registration reads already-installed (already
// human-approved) rows from here, it never promotes a dir it finds on disk. `installedMs` is the
// injected-clock stamp at the `tuitor install` ceremony (no ambient clock). `enabled` is RESERVED for
// a future per-extension enable/disable toggle: the column exists and the loader already skips a
// disabled row, but no command or route flips it yet, so today every installed extension is enabled.
// Frozen as a field now (additive guarantee) so wiring the toggle later does not bump the shape.
export const InstalledExtension = z
  .object({
    id: z.string(),
    name: z.string(),
    version: z.string(),
    manifest: ExtensionManifest,
    installedMs: z.number().int().nonnegative(),
    enabled: z.boolean(),
  })
  .strict();
export type InstalledExtension = z.infer<typeof InstalledExtension>;

export const ExtensionList = z.object({
  extensions: z.array(InstalledExtension),
});
export type ExtensionList = z.infer<typeof ExtensionList>;

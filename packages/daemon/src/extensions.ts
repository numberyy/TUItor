import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import {
  type Capability,
  contributedCapabilities,
  EXTENSION_API_VERSION,
  type ExtensionGraderDecl,
  type ExtensionManifest,
  ExtensionManifest as ExtensionManifestSchema,
  type ExtensionPrefabDecl,
  type InstalledExtension,
} from "@tuitor/schemas";
import type { ComponentLibrary } from "./component-library";
import type { GradeOutcome } from "./grader";
import type { Clock } from "./registrar";

// The extension loader + the installed trust rung (roadmap 06 "The installed rung"; ADR-0014/0019/0021;
// realizes v1.0 exit criterion 1). The fourth rung activates here: an extension is a deliberately-
// installed bundle of capability contributions (Graders, scene nodes, prefabs, ...) the daemon mounts
// at the `installed` rung — the SAME rung trust.ts:mayMountRestricted already treats like blessed
// (the stored reviewed source mounts in a Restricted session). Activating the rung is exactly: read a
// human-supplied extension dir, validate its manifest, scan its modules (accident prevention only —
// SECURITY.md), show the human, and ONLY on their deliberate confirm register its capabilities.
//
// THE TRUST INVARIANT. "installed" is a human trust act, not a property of code on disk. Running
// `tuitor install <dir>` is the human vouching for that code (like `npm i`, like bless). The loader
// therefore promotes capabilities to the installed rung ONLY through install(), which is reachable
// ONLY from the renderer-only `installExtension` Dispatch route (the agent can never reach it). On
// startup loadInstalled() re-registers the capabilities of ALREADY-installed rows from the ledger DB
// — it NEVER scans a directory and trusts what it finds. Trust lives in the install ledger, never the
// filesystem. The static import scan is accident-prevention (a clear message when a module reaches for
// node:fs/child_process/net — an honest mistake), NEVER a security boundary; it is trivially evaded by
// dynamic import, which is exactly why it is never claimed as security (the real boundary is the human
// install confirm, ADR-0006/0019).

// What an installed extension's capabilities expose to the daemon/renderer once registered. The
// daemon consults `graders` from grade() (a `graderType` no built-in strategy handles routes to the
// extension's pure callable); the renderer consults `sceneNodes`/`prefabs` at session start. All are
// in-memory, rebuilt from the ledger on startup — never persisted as live closures.

// The raw an extension Grader's pure callable reads (roadmap 06 "The installed rung"). An extension
// grader is a new graderType the three built-in strategies do not handle (e.g. "regex"); it reads the
// learner's `response` against its Item `body` and returns a GradeOutcome — the SAME outcome contract
// the built-in Grader returns, so the daemon's record path is unchanged downstream. PURE, exactly like
// the built-in Grader (no clock, no DB), validated at install.
export type ExtensionGradeInput = { response: string; body: unknown };
export type ExtensionGrader = (input: ExtensionGradeInput) => GradeOutcome;

// A registered extension Grader: the pure callable + the body formats it admits + the extension that
// owns it.
export type RegisteredGrader = {
  graderType: string;
  bodyFormats: ExtensionGraderDecl["bodyFormats"];
  grade: ExtensionGrader;
  extensionId: string;
};

// A registered scene-node renderer + its degradation outline (both required — a node with no outline
// would break the degradation-always-lands invariant). The render/outline shapes are the renderer's;
// the daemon carries them opaquely (it never renders), handing them to the renderer at session start.
export type RegisteredSceneNode = {
  type: string;
  render: unknown;
  outline: unknown;
  extensionId: string;
};

// A registered prefab: the registry Entry shape the renderer adds to REGISTRY at session start.
export type RegisteredPrefab = {
  name: string;
  def: unknown;
  propsSchema: ExtensionPrefabDecl["propsSchema"];
  interactive: boolean;
  extensionId: string;
};

type ExtensionRow = {
  id: string;
  name: string;
  version: string;
  manifest: string;
  source_path: string;
  installed_ms: number;
  enabled: number;
};

// The human's deliberate confirm at the install ceremony (mirrors the bless confirm seam in
// cli/src/bless.ts). The loader reads the manifest + runs the accident scan, hands BOTH to this
// callback, and registers nothing unless it returns true. The `y` IS the trust act — running
// `tuitor install` and confirming is the human vouching for the code (SECURITY.md).
export type InstallConfirm = (review: {
  manifest: ExtensionManifest;
  scan: { module: string; reason: string }[];
}) => boolean;

export type InstallResult =
  | { ok: true; extension: InstalledExtension }
  | { ok: false; reason: string };

// node builtins an honest contribution module should not reach for. Hygiene, NOT security: the scan is
// a static parse (no execution) that catches the common honest mistake early with a clear message; it
// is trivially evaded by dynamic import, so it is never the boundary — the human install confirm is.
const ACCIDENT_DENY: ReadonlySet<string> = new Set([
  "node:fs",
  "fs",
  "node:fs/promises",
  "node:child_process",
  "child_process",
  "node:net",
  "net",
  "node:http",
  "http",
  "node:https",
  "https",
  "node:os",
  "os",
  "node:process",
  "node:worker_threads",
]);

// Static accident scan of one contribution module (no execution — pure parse, ADR-0007 posture). An
// import of a denied node builtin returns a clear "this is hygiene, not security" reason; a source Bun
// cannot parse is reported too (a broken module should not register). Returns undefined when clean.
function scanModule(source: string): string | undefined {
  let imports: { path: string }[];
  try {
    imports = new Bun.Transpiler({ loader: "tsx" }).scanImports(source);
  } catch (e) {
    return `module did not parse: ${(e as Error).message}`;
  }
  for (const imp of imports) {
    if (ACCIDENT_DENY.has(imp.path)) {
      return `imports "${imp.path}" (accident prevention, not a security boundary — the real boundary is your deliberate install; SECURITY.md)`;
    }
  }
  return undefined;
}

// The file extension of a contributed module path (".js" / ".ts" / ".mjs"), defaulting to ".mjs" when
// a module has none, so the renderer materializes the source under the matching extension and a
// TS-authored node imports through Bun's TS path rather than being forced through .mjs.
function extOf(moduleRel: string): string {
  return extname(moduleRel) || ".mjs";
}

export class ExtensionRegistry {
  // In-memory capability tables, rebuilt from the ledger by loadInstalled() at startup and extended by
  // install() at install time. Keyed for the daemon/renderer consult paths. ENABLED extensions only —
  // loadInstalled/warm skip a disabled row, so a future enable/disable toggle drops a row's capabilities
  // here on the next re-register without uninstalling it (no such toggle exists yet; see `enabled`).
  private readonly graders = new Map<string, RegisteredGrader>();
  private readonly sceneNodes = new Map<string, RegisteredSceneNode>();
  private readonly prefabs = new Map<string, RegisteredPrefab>();

  constructor(
    private readonly db: Database,
    private readonly library: ComponentLibrary,
    private readonly clock: Clock,
    // The module loader seam (injected so tests load fixture modules without a filesystem import, and
    // so the live path goes through the SAME accident-containment as generated components). Given an
    // absolute module path it returns the module's exports. Defaults to a dynamic import.
    private readonly loadModule: (absPath: string) => Promise<Record<string, unknown>> = (p) =>
      import(p),
    // The module source reader (injected for tests; defaults to reading the file). Used by the
    // accident scan, which parses source WITHOUT executing it.
    private readonly readSource: (absPath: string) => string = (p) => readFileSync(p, "utf8"),
  ) {}

  // DISCOVER + VALIDATE + (on the human's confirm) INSTALL one extension dir, SYNCHRONOUSLY through the
  // durable trust act. The deliberate-install trust act: reachable ONLY from the renderer-only
  // `installExtension` route. Flow (loud refuse at every step, never a partial/silent load):
  //   1. Read <dir>/tuitor.extension.json and parse it against ExtensionManifest (a malformed/missing
  //      manifest, or one whose api range does not cover the host, is Refused).
  //   2. Static accident-scan every contributed module (hygiene, not security; SECURITY.md).
  //   3. Hand the manifest + scan summary to the human via `confirm`. Their `y` is the trust act.
  //   4. On yes: PERSIST — the install-ledger row plus each capability artifact as an 'installed'-rung
  //      component row (library.store + markInstalled), so the rung gate and the Restricted-session
  //      mount substitution already treat them correctly the instant this returns. NEVER auto-trusts:
  //      no confirm, nothing persisted.
  // The in-process capability CALLABLES (the live grader/scene-node/prefab maps) are loaded
  // asynchronously by loadCapabilities (a module import) — this method fires that load but does NOT
  // await it, so the sync Dispatch transaction path keeps its shape. The durable trust landing (the
  // installed-rung rows) is complete synchronously; the callables warm in just after. `install()` is
  // the async wrapper that DOES await the callables (for the CLI/direct callers that validate them).
  installSync(dir: string, confirm: InstallConfirm): InstallResult {
    // VALIDATE + SCAN through the SAME non-mutating path the renderer-only `previewExtension` route
    // shows the human (one source of truth for what the install ceremony presents). A failure here is a
    // loud Refusal — nothing is persisted.
    const pre = this.preview(dir);
    if (!pre.ok) return { ok: false, reason: pre.reason };
    const { manifest, root } = pre;
    const id = `${manifest.name}@${manifest.version}`;

    // The human's deliberate confirm — the trust act. No confirm, nothing persisted, nothing trusted.
    if (!confirm({ manifest, scan: pre.scan })) {
      return { ok: false, reason: "install declined by the user" };
    }

    // The trust act happened: PERSIST the durable installed-rung landing synchronously.
    const installedMs = this.clock();
    this.persist(id, manifest, root, installedMs);

    return {
      ok: true,
      extension: {
        id,
        name: manifest.name,
        version: manifest.version,
        manifest,
        installedMs,
        enabled: true,
      },
    };
  }

  // NON-MUTATING discover + validate + accident-scan of one extension dir — the review payload the
  // install ceremony shows the human BEFORE the trust act (the renderer-only `previewExtension` route,
  // and installSync above, both ride this so the scan the human sees is exactly the scan that gates the
  // install). Reads the manifest as data + statically scans every contributed module; persists NOTHING,
  // imports NOTHING. A malformed/missing manifest, an out-of-api-range target, an already-installed id,
  // or a module that escapes the dir / cannot be read is a loud Refusal (no partial preview).
  preview(dir: string):
    | {
        ok: true;
        root: string;
        manifest: ExtensionManifest;
        scan: { module: string; reason: string }[];
      }
    | { ok: false; reason: string } {
    const root = resolve(dir);
    let raw: string;
    try {
      raw = this.readSource(join(root, "tuitor.extension.json"));
    } catch (e) {
      return { ok: false, reason: `no tuitor.extension.json in ${root}: ${(e as Error).message}` };
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (e) {
      return {
        ok: false,
        reason: `tuitor.extension.json is not valid JSON: ${(e as Error).message}`,
      };
    }
    const parsed = ExtensionManifestSchema.safeParse(json);
    if (!parsed.success) {
      return { ok: false, reason: `malformed extension manifest: ${parsed.error.message}` };
    }
    const manifest = parsed.data;
    // The api version handshake (loud, never silent): the host satisfies the extension only if its
    // EXTENSION_API_VERSION falls inside the targeted [min,max]. An out-of-range extension does not
    // partially load — it is Refused with the reason.
    if (manifest.api.min > EXTENSION_API_VERSION || manifest.api.max < EXTENSION_API_VERSION) {
      return {
        ok: false,
        reason: `extension targets api [${manifest.api.min},${manifest.api.max}] but this host is api ${EXTENSION_API_VERSION}`,
      };
    }
    const id = `${manifest.name}@${manifest.version}`;
    if (this.installedRow(id)) {
      return {
        ok: false,
        reason: `extension ${id} is already installed; bump the version to re-install`,
      };
    }

    // Trust-rung collision guard (security): every contributed capability artifact is persisted as an
    // `ext:<name>@<version>` component row. If such a row ALREADY exists at a NON-installed rung, the
    // agent (or any prior path) pre-created it — persisting over it would either silently skip
    // (leaving the agent's quarantined source standing while the ledger claims "installed") or promote
    // un-reviewed code to the installed rung. Either is a trust bypass, so REFUSE the whole install
    // loudly here, before the human is asked to confirm. An existing installed-rung row is the
    // already-installed case handled above; this only fires on a quarantined/approved/blessed collision.
    for (const artifactId of this.contributedArtifactIds(manifest)) {
      const rung = this.library.rungOf(artifactId);
      if (rung !== undefined && rung !== "installed") {
        return {
          ok: false,
          reason: `a component named ${artifactId} already exists at the ${rung} rung — refusing install (an installed extension never adopts an un-reviewed component the agent may have authored; bump the version)`,
        };
      }
    }

    // The accident scan over every contributed module (parse only, no execution).
    const modules = this.contributedModules(manifest);
    const scan: { module: string; reason: string }[] = [];
    for (const rel of modules) {
      const abs = this.resolveModule(root, rel);
      if (!abs) {
        return { ok: false, reason: `contributed module "${rel}" escapes the extension dir` };
      }
      let source: string;
      try {
        source = this.readSource(abs);
      } catch (e) {
        return {
          ok: false,
          reason: `cannot read contributed module "${rel}": ${(e as Error).message}`,
        };
      }
      const reason = scanModule(source);
      if (reason) scan.push({ module: rel, reason });
    }

    return { ok: true, root, manifest, scan };
  }

  // The async install (CLI/direct callers): the synchronous trust act, then AWAIT the in-process
  // capability callables so a malformed contribution (a non-callable export) surfaces at install time
  // rather than only being logged at the next startup re-register. On a persist failure it short-
  // circuits without loading callables.
  async install(dir: string, confirm: InstallConfirm): Promise<InstallResult> {
    const result = this.installSync(dir, confirm);
    if (!result.ok) return result;
    await this.loadCapabilities(
      result.extension.id,
      result.extension.manifest,
      this.installedRow(result.extension.id)?.source_path ?? resolve(dir),
    );
    return result;
  }

  // STARTUP re-registration (roadmap 06): re-register the in-process capability callables of every
  // ENABLED, ALREADY-installed ledger row. This reads the install ledger — the human's prior trust acts
  // — and NEVER promotes a dir it finds on disk. A row whose modules no longer load is skipped with a
  // logged note (degradation lands: a missing extension just doesn't register, it never crashes the
  // daemon — its installed-rung component rows persist regardless). Idempotent: clears the in-memory
  // tables first so a re-run does not double-register.
  async loadInstalled(): Promise<void> {
    this.graders.clear();
    this.sceneNodes.clear();
    this.prefabs.clear();
    for (const row of this.rows()) {
      if (row.enabled !== 1) continue;
      const manifest = this.manifestOf(row);
      try {
        await this.loadCapabilities(row.id, manifest, row.source_path);
      } catch (e) {
        console.error(
          `[tuitord] extension ${row.id} failed to re-register (skipped, not trusted away): ${(e as Error).message}`,
        );
      }
    }
  }

  // Warm the in-process capability callables of ONE already-persisted extension (the install route
  // calls this off the transaction after installSync). Unlike loadInstalled() it does not clear the
  // maps — it only adds the one extension's callables, so a concurrent extension's live callables are
  // never briefly dropped. A module that no longer loads is logged and skipped (degradation lands).
  async warm(id: string): Promise<void> {
    const row = this.installedRow(id);
    if (row?.enabled !== 1) return;
    try {
      await this.loadCapabilities(row.id, this.manifestOf(row), row.source_path);
    } catch (e) {
      console.error(
        `[tuitord] extension ${id} failed to warm (skipped, not trusted away): ${(e as Error).message}`,
      );
    }
  }

  // PERSIST (synchronous): the install ledger is written by the caller; here we store each capability
  // artifact as an 'installed'-rung component row — the durable landing the rung gate + the Restricted-
  // session mount substitution read. The row carries the contribution's module source (so the mount
  // substitution has a reviewed source to serve, like a blessed component) and declares the CAPABILITY
  // it grants (derived from the contribution kind), so an installed-rung row legitimately holds a
  // capability beyond "none" — exactly what the agent's quarantined rows can never do. Provenance is
  // the install act, not a learner session: an installed artifact carries no untrusted birth session
  // (the human vouched for it). Idempotent: an existing id is left standing (a startup re-run is safe).
  private persist(
    id: string,
    manifest: ExtensionManifest,
    root: string,
    installedMs: number,
  ): void {
    this.db
      .query(
        "INSERT INTO extensions (id, name, version, manifest, source_path, installed_ms, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)",
      )
      .run(id, manifest.name, manifest.version, JSON.stringify(manifest), root, installedMs);
    // The capability each artifact is stamped with is DERIVED from contributedCapabilities (the schema's
    // canonical contribution-kind→Capability map the rung gate reads), not a literal hand-kept here, so
    // the documented single source of truth is the actual one — no silent drift between the loader and
    // the gate. contributedCapabilities returns the present kinds' caps; an artifact's kind is one of
    // them by construction (we only iterate a kind's decls when that kind is present).
    const caps = new Set(contributedCapabilities(manifest));
    const capFor = (kind: Capability): Capability => {
      if (!caps.has(kind)) throw new Error(`contributedCapabilities omitted "${kind}" for ${id}`);
      return kind;
    };
    const c = manifest.contributes;
    for (const decl of c.graders ?? [])
      this.storeArtifact(decl.graderType, manifest.version, decl.module, root, capFor("graders"));
    for (const decl of c.sceneNodes ?? [])
      this.storeArtifact(decl.type, manifest.version, decl.module, root, capFor("scene-nodes"));
    for (const decl of c.prefabs ?? [])
      this.storeArtifact(decl.name, manifest.version, decl.module, root, capFor("prefabs"));
  }

  // Store one capability artifact as an 'installed'-rung component row carrying its capability.
  // The collision guard in preview() already refused any pre-existing non-installed `ext:` row before
  // we ever reach here, so a row that exists at this point is an already-installed-rung artifact (a
  // startup re-run / idempotent re-install) — left standing. A NON-installed collision here would be a
  // trust bypass (the agent's quarantined source served as installed), so it throws loudly rather than
  // silently skipping: defence-in-depth behind the preview guard, never a partial/ledger-inconsistent
  // install.
  private storeArtifact(
    artifactName: string,
    version: string,
    moduleRel: string,
    root: string,
    capability: Capability,
  ): void {
    const name = `ext:${artifactName}`;
    const compId = `${name}@${version}`;
    const rung = this.library.rungOf(compId);
    if (rung === "installed") return; // already landed (idempotent re-install / startup re-run)
    if (rung !== undefined) {
      throw new Error(
        `cannot store extension artifact ${compId}: a component already exists at the ${rung} rung`,
      );
    }
    const abs = this.resolveModule(root, moduleRel);
    const source = abs ? this.readSource(abs) : "";
    this.library.store({
      name,
      version,
      source,
      manifest: {
        manifestVersion: 1,
        name,
        version,
        description: `installed ${capability} contribution ${artifactName}`,
        propsSchema: {},
        events: [],
        capabilities: [capability],
        provenance: { sessionId: "installed", tainted: false },
      },
      birthSession: "installed",
      tainted: false,
    });
    this.library.markInstalled(compId);
  }

  // LOAD CAPABILITIES (async): populate the in-process capability callables by importing each
  // contribution module through the injected loader (the same accident-containment posture as generated
  // components). Pure validation: an export that is not callable where it must be is a loud error (a
  // malformed contribution must not register a non-callable). Only the in-memory maps are touched —
  // the durable installed-rung rows were already written by persist().
  private async loadCapabilities(
    id: string,
    manifest: ExtensionManifest,
    root: string,
  ): Promise<void> {
    const c = manifest.contributes;
    for (const decl of c.graders ?? []) {
      const fn = await this.resolveExport(root, decl.module, decl.export);
      if (typeof fn !== "function") {
        throw new Error(`grader export "${decl.export}" in ${decl.module} is not a function`);
      }
      this.graders.set(decl.graderType, {
        graderType: decl.graderType,
        bodyFormats: decl.bodyFormats,
        grade: fn as RegisteredGrader["grade"],
        extensionId: id,
      });
    }
    for (const decl of c.sceneNodes ?? []) {
      const render = await this.resolveExport(root, decl.module, decl.rendererExport);
      const outline = await this.resolveExport(root, decl.module, decl.outlineExport);
      if (typeof render !== "function" || typeof outline !== "function") {
        throw new Error(`scene-node "${decl.type}" render/outline export is not a function`);
      }
      this.sceneNodes.set(decl.type, { type: decl.type, render, outline, extensionId: id });
    }
    for (const decl of c.prefabs ?? []) {
      const def = await this.resolveExport(root, decl.module, decl.defExport);
      this.prefabs.set(decl.name, {
        name: decl.name,
        def,
        propsSchema: decl.propsSchema,
        interactive: decl.interactive,
        extensionId: id,
      });
    }
  }

  // The in-memory grader table the daemon's grade() consults (a graderType no built-in strategy
  // handles routes here). Only ENABLED extensions are present.
  graderFor(graderType: string): RegisteredGrader | undefined {
    return this.graders.get(graderType);
  }

  // Body formats an extension grader admits — the daemon extends its in-memory GRADER_FORMATS copy
  // with these at the seam (the frozen schema enum is untouched).
  graderTypes(): RegisteredGrader[] {
    return [...this.graders.values()];
  }

  // The extension-grader lookup the daemon's grade() consults for an `extension` GradeInput: by
  // graderType id to the registered pure callable, or undefined for an unhandled type. Passed straight
  // to grade() as its second argument so the Grader stays the ONE seam (ADR-0012) — the extension
  // grader rides it exactly like the three built-in strategies. Only ENABLED extensions are present.
  graderLookup(): (type: string) => RegisteredGrader["grade"] | undefined {
    return (type) => this.graders.get(type)?.grade;
  }

  // The scene-node renderers the renderer consults before its default throw (degradation still lands
  // via the outline). Handed to the renderer at session start.
  sceneNodeFor(type: string): RegisteredSceneNode | undefined {
    return this.sceneNodes.get(type);
  }

  sceneNodeTypes(): RegisteredSceneNode[] {
    return [...this.sceneNodes.values()];
  }

  // The enabled extension scene nodes' SOURCE + export names — what the renderer PROCESS needs to
  // register them at session start (roadmap 06 "The installed rung"; the cross-process delivery of the
  // scene-node seam). The daemon carries the live render/outline callables in-process for itself, but
  // the renderer is a separate client process that cannot share a closure: it imports the module source
  // (the SAME `data:`-URL load path a Generated Component crosses) and registers the named exports via
  // registerExtensionSceneNodes. The source is the installed-rung row the install ceremony already
  // reviewed and persisted (ext:<type>@<version>), so nothing un-reviewed crosses — an installed
  // extension's source is exactly as trusted as a blessed component's. Only ENABLED extensions appear.
  enabledSceneNodeSources(): {
    type: string;
    source: string;
    moduleExt: string;
    rendererExport: string;
    outlineExport: string;
  }[] {
    const out: {
      type: string;
      source: string;
      moduleExt: string;
      rendererExport: string;
      outlineExport: string;
    }[] = [];
    for (const row of this.rows()) {
      if (row.enabled !== 1) continue;
      const manifest = this.manifestOf(row);
      for (const decl of manifest.contributes.sceneNodes ?? []) {
        const compId = `ext:${decl.type}@${row.version}`;
        // Serve source ONLY from a row sitting at the installed rung (the human's reviewed, vouched-for
        // code). A row at any other rung is not the install ceremony's reviewed artifact — never ship it
        // to the renderer process to import. Defence-in-depth behind the install-time collision guard:
        // even if a non-installed `ext:` row somehow exists, its source never crosses to be executed.
        if (this.library.rungOf(compId) !== "installed") continue;
        const source = this.library.get(compId)?.source;
        if (!source) continue; // a row whose stored source vanished simply doesn't ship — degradation lands
        out.push({
          type: decl.type,
          source,
          // The contributed module's real file extension (".js"/".ts"/".mjs"), so the renderer
          // materializes it under that extension — a TS-authored scene node imports through Bun's TS
          // path exactly as the daemon's own filesystem import does, not forced through .mjs (which
          // would throw on TS syntax and silently degrade the renderer's node while the daemon's loads).
          moduleExt: extOf(decl.module),
          rendererExport: decl.rendererExport,
          outlineExport: decl.outlineExport,
        });
      }
    }
    return out;
  }

  // The prefab Entry rows the renderer adds to its REGISTRY at session start (resolveArtifact already
  // floors unknowns, so a disabled/absent extension degrades cleanly).
  enabledPrefabs(): RegisteredPrefab[] {
    return [...this.prefabs.values()];
  }

  // The install ledger (`tuitor extensions --list`). Newest install first.
  list(): InstalledExtension[] {
    return this.rows()
      .sort((a, b) => b.installed_ms - a.installed_ms)
      .map((row) => ({
        id: row.id,
        name: row.name,
        version: row.version,
        manifest: this.manifestOf(row),
        installedMs: row.installed_ms,
        enabled: row.enabled === 1,
      }));
  }

  private installedRow(id: string): ExtensionRow | undefined {
    return (
      this.db.query<ExtensionRow, [string]>("SELECT * FROM extensions WHERE id = ?").get(id) ??
      undefined
    );
  }

  private rows(): ExtensionRow[] {
    return this.db.query<ExtensionRow, []>("SELECT * FROM extensions").all();
  }

  private manifestOf(row: ExtensionRow): ExtensionManifest {
    return ExtensionManifestSchema.parse(JSON.parse(row.manifest));
  }

  // The `ext:<name>@<version>` component ids a manifest's capability artifacts (graders, scene nodes,
  // prefabs) would persist — the rows the install ceremony stamps at the installed rung. Used by the
  // collision guard to refuse an install that would clobber/adopt a pre-existing non-installed row.
  private contributedArtifactIds(manifest: ExtensionManifest): string[] {
    const c = manifest.contributes;
    const v = manifest.version;
    return [
      ...(c.graders ?? []).map((d) => `ext:${d.graderType}@${v}`),
      ...(c.sceneNodes ?? []).map((d) => `ext:${d.type}@${v}`),
      ...(c.prefabs ?? []).map((d) => `ext:${d.name}@${v}`),
    ];
  }

  // The distinct relative module paths a manifest's contributions reference (for the accident scan).
  private contributedModules(manifest: ExtensionManifest): string[] {
    const c = manifest.contributes;
    const mods = [
      ...(c.graders ?? []).map((d) => d.module),
      ...(c.sceneNodes ?? []).map((d) => d.module),
      ...(c.prefabs ?? []).map((d) => d.module),
      ...(c.tools ?? []).map((d) => d.module),
      ...(c.wakePolicies ?? []).map((d) => d.module),
      ...(c.skillPacks ?? []).map((d) => d.module),
    ];
    return [...new Set(mods)];
  }

  // Resolve a contribution module path to an absolute path INSIDE the extension dir. A path that
  // escapes the dir (`../`, an absolute path elsewhere) returns undefined — a contribution may only
  // reference modules it ships, never reach outside its own bundle.
  private resolveModule(root: string, rel: string): string | undefined {
    if (isAbsolute(rel)) return undefined;
    const abs = resolve(root, rel);
    if (abs !== root && !abs.startsWith(`${root}/`)) return undefined;
    return abs;
  }

  private async resolveExport(
    root: string,
    moduleRel: string,
    exportName: string,
  ): Promise<unknown> {
    const abs = this.resolveModule(root, moduleRel);
    if (!abs) throw new Error(`contributed module "${moduleRel}" escapes the extension dir`);
    const mod = await this.loadModule(abs);
    if (!(exportName in mod)) {
      throw new Error(`module ${moduleRel} has no export "${exportName}"`);
    }
    return mod[exportName];
  }
}

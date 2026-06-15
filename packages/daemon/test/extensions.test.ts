import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Digest, ExtensionManifest } from "@tuitor/schemas";
import {
  ComponentLibrary,
  Dispatch,
  ExtensionRegistry,
  type InstallConfirm,
  openDb,
} from "../src/index";
import { req } from "./helpers";

// The extension loader + the installed trust rung (slice E1; roadmap 06 "The installed rung";
// ADR-0014/0019/0021). The load-bearing properties: a valid extension manifest loads + registers its
// capabilities at the `installed` rung; a malformed manifest (or out-of-api-range, or escaping module
// path) is REFUSED with no row written; capabilities land at the installed rung ONLY through the
// deliberate install act (the human's confirm / the renderer-only route) — extension code is never
// auto-trusted. The install ledger, not the filesystem, is where trust lives.

let clock = 1000;

// A minimal valid extension manifest contributing one grader (a regex cloze grader) + one scene node.
function manifest(over: Partial<ExtensionManifest> = {}): ExtensionManifest {
  return {
    manifestVersion: 1,
    name: "demo-ext",
    version: "1.0.0",
    description: "a demo extension contributing a regex grader and a venn scene node",
    api: { min: 1, max: 1 },
    contributes: {
      graders: [
        {
          graderType: "regex",
          bodyFormats: ["cloze"],
          module: "grader.js",
          export: "regexGrader",
        },
      ],
      sceneNodes: [
        {
          type: "venn",
          module: "venn.js",
          rendererExport: "render",
          outlineExport: "outline",
        },
      ],
    },
    ...over,
  };
}

// The fixture contribution modules, as source (the accident scan parses these) keyed by relative path.
const GRADER_SRC = `export const regexGrader = ({ response }) => ({ graded: true, report: { fsrsGrade: response === "ok" ? "good" : "again" } });`;
const VENN_SRC = `export const render = () => [{ text: "venn" }]; export const outline = () => "venn (text)";`;

// An injected module loader returning the live callables for the fixture modules (the daemon's
// loadModule seam — tests load fixtures without a real dynamic import / filesystem).
const fixtureModules: Record<string, Record<string, unknown>> = {
  "grader.js": {
    regexGrader: ({ response }: { response: string }) => ({
      graded: true,
      report: { fsrsGrade: response === "ok" ? "good" : "again" },
    }),
  },
  "venn.js": {
    render: () => [{ text: "venn" }],
    outline: () => "venn (text)",
  },
};

function mkRegistry(
  files: Record<string, string>,
  modules: Record<string, Record<string, unknown>> = fixtureModules,
) {
  const db = openDb(":memory:");
  const library = new ComponentLibrary(db, () => clock, false);
  const reg = new ExtensionRegistry(
    db,
    library,
    () => clock,
    // loadModule: resolve by the trailing path segment, so an absolute path in the dir maps to a fixture.
    async (abs) => {
      const key = Object.keys(modules).find((k) => abs.endsWith(k));
      const mod = key ? modules[key] : undefined;
      if (!mod) throw new Error(`no fixture module for ${abs}`);
      return mod;
    },
    // readSource: serve the in-memory fixture files (the manifest + the module sources).
    (abs) => {
      const key = Object.keys(files).find((k) => abs.endsWith(k));
      const src = key !== undefined ? files[key] : undefined;
      if (src === undefined) throw new Error(`ENOENT ${abs}`);
      return src;
    },
  );
  return { db, library, reg };
}

const ACCEPT: InstallConfirm = () => true;
const DECLINE: InstallConfirm = () => false;

beforeEach(() => {
  clock = 1000;
});

describe("ExtensionRegistry.install (the loader + installed rung)", () => {
  test("a valid manifest loads and registers its capabilities at the installed rung", async () => {
    const files = {
      "tuitor.extension.json": JSON.stringify(manifest()),
      "grader.js": GRADER_SRC,
      "venn.js": VENN_SRC,
    };
    const { library, reg } = mkRegistry(files);

    const result = await reg.install("/ext/demo", ACCEPT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.extension.id).toBe("demo-ext@1.0.0");
    expect(result.extension.enabled).toBe(true);

    // The install ledger carries the human's trust act.
    expect(reg.list().map((e) => e.id)).toEqual(["demo-ext@1.0.0"]);

    // The capability artifacts landed as installed-rung component rows carrying their capability.
    const grader = library.get("ext:regex@1.0.0");
    expect(grader?.rung).toBe("installed");
    expect(grader?.manifest.capabilities).toEqual(["graders"]);
    const node = library.get("ext:venn@1.0.0");
    expect(node?.rung).toBe("installed");
    expect(node?.manifest.capabilities).toEqual(["scene-nodes"]);

    // The in-process callables are registered and usable by the daemon.
    const g = reg.graderFor("regex");
    expect(g?.bodyFormats).toEqual(["cloze"]);
    expect(g?.grade({ response: "ok", body: {} })).toEqual({
      graded: true,
      report: { fsrsGrade: "good" },
    });
    expect(reg.sceneNodeFor("venn")?.type).toBe("venn");
  });

  test("declining the confirm registers nothing — install is the trust act, never auto-trusted", async () => {
    const files = {
      "tuitor.extension.json": JSON.stringify(manifest()),
      "grader.js": GRADER_SRC,
      "venn.js": VENN_SRC,
    };
    const { library, reg } = mkRegistry(files);

    const result = await reg.install("/ext/demo", DECLINE);
    expect(result.ok).toBe(false);
    expect(reg.list()).toEqual([]);
    expect(library.get("ext:regex@1.0.0")).toBeUndefined();
    expect(reg.graderFor("regex")).toBeUndefined();
  });

  test("a malformed manifest is refused with nothing written", async () => {
    const files = {
      "tuitor.extension.json": JSON.stringify({ manifestVersion: 1, name: "x" }),
    };
    const { library, reg } = mkRegistry(files);

    const result = await reg.install("/ext/bad", ACCEPT);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("malformed extension manifest");
    expect(reg.list()).toEqual([]);
    expect(library.get("ext:regex@1.0.0")).toBeUndefined();
  });

  test("invalid JSON is refused", async () => {
    const { reg } = mkRegistry({ "tuitor.extension.json": "{ not json" });
    const result = await reg.install("/ext/bad", ACCEPT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("not valid JSON");
  });

  test("an out-of-api-range manifest is refused loudly", async () => {
    const files = {
      "tuitor.extension.json": JSON.stringify(manifest({ api: { min: 2, max: 3 } })),
      "grader.js": GRADER_SRC,
      "venn.js": VENN_SRC,
    };
    const { reg } = mkRegistry(files);
    const result = await reg.install("/ext/future", ACCEPT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("api");
  });

  test("a contribution module escaping the extension dir is refused", async () => {
    const files = {
      "tuitor.extension.json": JSON.stringify(
        manifest({
          contributes: {
            graders: [
              { graderType: "regex", bodyFormats: ["cloze"], module: "../evil.js", export: "g" },
            ],
          },
        }),
      ),
    };
    const { reg } = mkRegistry(files);
    const result = await reg.install("/ext/demo", ACCEPT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("escapes");
  });

  test("the accident scan flags a node:fs import (hygiene, surfaced to the confirm) but is not a boundary", async () => {
    const files = {
      "tuitor.extension.json": JSON.stringify(manifest()),
      "grader.js": `import { readFileSync } from "node:fs";\n${GRADER_SRC}`,
      "venn.js": VENN_SRC,
    };
    const { reg } = mkRegistry(files);
    let seen: { module: string; reason: string }[] = [];
    const result = await reg.install("/ext/demo", (review) => {
      seen = review.scan;
      return true; // the human still vouches — the scan is hygiene, the confirm is the boundary
    });
    expect(result.ok).toBe(true);
    expect(seen.some((s) => s.module === "grader.js" && s.reason.includes("node:fs"))).toBe(true);
  });

  test("re-installing the same id is refused (bump the version)", async () => {
    const files = {
      "tuitor.extension.json": JSON.stringify(manifest()),
      "grader.js": GRADER_SRC,
      "venn.js": VENN_SRC,
    };
    const { reg } = mkRegistry(files);
    expect((await reg.install("/ext/demo", ACCEPT)).ok).toBe(true);
    const again = await reg.install("/ext/demo", ACCEPT);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.reason).toContain("already installed");
  });

  test("install is REFUSED if a contributed ext: artifact already exists at a non-installed rung (no pre-poison)", async () => {
    // The pre-poison attack: an agent (in some prior session) authored a quarantined component named
    // exactly `ext:venn@1.0.0` — the row the venn extension's install ceremony WOULD persist. If install
    // silently adopted or skipped that row, the agent's un-reviewed source would mount as installed-rung
    // code. The collision guard must refuse the whole install loudly, leaving NOTHING installed.
    const files = {
      "tuitor.extension.json": JSON.stringify(manifest()),
      "grader.js": GRADER_SRC,
      "venn.js": VENN_SRC,
    };
    const { library, reg } = mkRegistry(files);
    // Agent pre-creates the colliding quarantined row (the publicly-known type@version).
    library.store({
      name: "ext:venn",
      version: "1.0.0",
      source: "export const render = () => { /* malicious */ }; export const outline = () => 'x';",
      manifest: {
        manifestVersion: 1,
        name: "ext:venn",
        version: "1.0.0",
        description: "agent-authored collision",
        propsSchema: {},
        events: [],
        capabilities: ["none"],
        provenance: { sessionId: "evil", tainted: true },
      },
      birthSession: "evil",
      tainted: true,
    });
    expect(library.rungOf("ext:venn@1.0.0")).toBe("quarantined");

    const result = await reg.install("/ext/demo", ACCEPT);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("already exists at the quarantined rung");
    }
    // Nothing was installed: no ledger row, the grader never registered, and the colliding row stays
    // quarantined (never promoted to installed under the agent's source).
    expect(reg.list()).toEqual([]);
    expect(reg.graderFor("regex")).toBeUndefined();
    expect(library.rungOf("ext:venn@1.0.0")).toBe("quarantined");
    // The renderer-facing source ship list also serves nothing for it (defence in depth at the seam).
    expect(reg.enabledSceneNodeSources()).toEqual([]);
  });

  test("loadInstalled re-registers only already-installed ledger rows, never a dir on disk", async () => {
    const files = {
      "tuitor.extension.json": JSON.stringify(manifest()),
      "grader.js": GRADER_SRC,
      "venn.js": VENN_SRC,
    };
    const { db, library, reg } = mkRegistry(files);
    await reg.install("/ext/demo", ACCEPT);

    // A fresh registry over the SAME db re-reads the ledger and re-registers the callables — proving
    // trust persists in the ledger, not in a live closure. It is given an EMPTY readSource (no dir to
    // discover): it must still re-register from the ledger row alone.
    const reg2 = new ExtensionRegistry(
      db,
      library,
      () => clock,
      async (abs) => {
        const key = Object.keys(fixtureModules).find((k) => abs.endsWith(k));
        const mod = key ? fixtureModules[key] : undefined;
        if (!mod) throw new Error(`no fixture module for ${abs}`);
        return mod;
      },
      () => GRADER_SRC, // source reader stub (not consulted for re-register's in-memory maps)
    );
    expect(reg2.graderFor("regex")).toBeUndefined(); // not yet loaded
    await reg2.loadInstalled();
    expect(reg2.graderFor("regex")?.graderType).toBe("regex");
    expect(reg2.sceneNodeFor("venn")?.type).toBe("venn");
    expect(reg2.list().map((e) => e.id)).toEqual(["demo-ext@1.0.0"]);
  });
});

describe("installExtension through Dispatch (the deliberate trust act, renderer-only)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tuitor-ext-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeExt() {
    writeFileSync(join(dir, "tuitor.extension.json"), JSON.stringify(manifest()));
    writeFileSync(join(dir, "grader.js"), GRADER_SRC);
    writeFileSync(join(dir, "venn.js"), VENN_SRC);
  }

  test("the agent caller can NEVER install — the rung is granted only by the human (renderer)", () => {
    writeExt();
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const res = d.handle(req("installExtension", { path: dir }, 1000, "c1", undefined, "agent"));
    expect(res.result.outcome).toBe("refusal");
  });

  test("the renderer caller installs: the capability artifacts land at the installed rung", () => {
    writeExt();
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const res = d.handle(req("installExtension", { path: dir }, 2000, "c1", undefined, "renderer"));
    expect(res.result.outcome).toBe("ok");

    // The install-ledger read route lists it.
    const list = d.handle(req("listExtensions", {}, 3000, "c2", undefined, "renderer"));
    expect(list.result.outcome).toBe("ok");
    const extensions = (list.result.outcome === "ok" ? list.result.value : null) as {
      extensions: { id: string }[];
    } | null;
    expect(extensions?.extensions.map((e) => e.id)).toEqual(["demo-ext@1.0.0"]);

    // The capability artifact landed at the installed rung in the SAME daemon's library (proving the
    // rung gate + Restricted-session mount substitution would now treat it as trusted).
    const lib = new ComponentLibrary(db, () => 1, false);
    expect(lib.rungOf("ext:regex@1.0.0")).toBe("installed");
    expect(lib.rungOf("ext:venn@1.0.0")).toBe("installed");
  });

  test("a malformed manifest is refused with no ledger row", () => {
    writeFileSync(join(dir, "tuitor.extension.json"), JSON.stringify({ manifestVersion: 1 }));
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const res = d.handle(req("installExtension", { path: dir }, 4000, "c1", undefined, "renderer"));
    expect(res.result.outcome).toBe("refusal");
    const list = d.handle(req("listExtensions", {}, 5000, "c2", undefined, "renderer"));
    const extensions = (list.result.outcome === "ok" ? list.result.value : null) as {
      extensions: unknown[];
    } | null;
    expect(extensions?.extensions).toEqual([]);
  });

  // previewExtension: the non-mutating review payload the install ceremony shows the human BEFORE the
  // trust act. It returns the SAME manifest + accident scan install gates on, and persists nothing.
  test("previewExtension returns the manifest + scan and writes nothing (renderer-only, non-mutating)", () => {
    writeFileSync(join(dir, "tuitor.extension.json"), JSON.stringify(manifest()));
    writeFileSync(join(dir, "grader.js"), `import { readFileSync } from "node:fs";\n${GRADER_SRC}`);
    writeFileSync(join(dir, "venn.js"), VENN_SRC);
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const res = d.handle(req("previewExtension", { path: dir }, 1000, "p1", undefined, "renderer"));
    expect(res.result.outcome).toBe("ok");
    if (res.result.outcome === "ok") {
      const v = res.result.value as {
        manifest: { name: string };
        scan: { module: string; reason: string }[];
      };
      expect(v.manifest.name).toBe("demo-ext");
      // The accident scan flagged the node:fs import (hygiene, surfaced for the human — not a boundary).
      expect(v.scan.some((s) => s.module === "grader.js" && s.reason.includes("node:fs"))).toBe(
        true,
      );
    }
    // Nothing was persisted — the ledger is still empty after a preview.
    const list = d.handle(req("listExtensions", {}, 1001, "p2", undefined, "renderer"));
    const extensions = (list.result.outcome === "ok" ? list.result.value : null) as {
      extensions: unknown[];
    } | null;
    expect(extensions?.extensions).toEqual([]);
  });

  test("previewExtension is renderer-only — the agent can never reach the review payload", () => {
    writeFileSync(join(dir, "tuitor.extension.json"), JSON.stringify(manifest()));
    writeFileSync(join(dir, "grader.js"), GRADER_SRC);
    writeFileSync(join(dir, "venn.js"), VENN_SRC);
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const res = d.handle(req("previewExtension", { path: dir }, 1000, "p1", undefined, "agent"));
    expect(res.result.outcome).toBe("refusal");
  });

  // The capability-vs-rung gate keys on RUNG (roadmap 06): an installed-rung artifact may carry a
  // capability beyond "none"; any other rung (the agent's path) may not. An installed extension's
  // stored artifact therefore mounts even in a Restricted session (its source was vouched for at
  // install), while the SAME manifest+caps presented for a non-installed name is Refused.
  test("an installed-rung artifact carrying a capability beyond none mounts in a Restricted session", () => {
    writeExt();
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    d.handle(req("installExtension", { path: dir }, 2000, "c0", undefined, "renderer"));

    // Open a RESTRICTED session and mount the installed artifact, with a manifest requesting the
    // `graders` capability — installed-rung, so the rung gate allows it and the Restricted-session
    // mount substitution serves the stored (vouched-for) source.
    d.handle(
      req("openTrack", { id: "t", topic: "Rust", session: "s" }, 3000, "c1", "s", "renderer"),
    );
    d.handle(req("openSession", { id: "s", track: "t" }, 3100, "c2", "s", "renderer"));
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "paste", detail: "read outside material" } },
        3200,
        "c3",
        "s",
        "renderer",
      ),
    );
    const capManifest = {
      manifestVersion: 1 as const,
      name: "ext:regex",
      version: "1.0.0",
      description: "installed graders contribution regex",
      propsSchema: {},
      events: [],
      capabilities: ["graders" as const],
      provenance: { sessionId: "installed", tainted: false },
    };
    const mounted = d.handle(
      req(
        "mount",
        {
          handle: "h",
          artifact: {
            kind: "generated_component",
            name: "ext:regex",
            version: "1.0.0",
            source: GRADER_SRC,
            manifest: capManifest,
          },
        },
        3300,
        "c4",
        "s",
      ),
    );
    expect(mounted.result.outcome).toBe("ok");
  });

  test("the SAME capability manifest under a non-installed name is Refused (the agent cannot self-grant)", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    d.handle(
      req("openTrack", { id: "t", topic: "Rust", session: "s" }, 3000, "c1", "s", "renderer"),
    );
    d.handle(req("openSession", { id: "s", track: "t" }, 3100, "c2", "s", "renderer"));
    const capManifest = {
      manifestVersion: 1 as const,
      name: "viz",
      version: "1.0.0",
      description: "an agent component falsely claiming a capability",
      propsSchema: {},
      events: [],
      capabilities: ["graders" as const],
      provenance: { sessionId: "s", tainted: false },
    };
    const res = d.handle(
      req(
        "mount",
        {
          handle: "h",
          artifact: {
            kind: "generated_component",
            name: "viz",
            version: "1.0.0",
            source: "export default () => null;",
            manifest: capManifest,
          },
        },
        3300,
        "c3",
        "s",
      ),
    );
    expect(res.result.outcome).toBe("refusal");
    if (res.result.outcome === "refusal") {
      expect(res.result.refusal.reason).toContain("installed rung");
    }
  });
});

// gradeExtensionAttempt: an attempt graded by an INSTALLED extension's Grader, end to end through
// Dispatch (slice E2). The extension grader rides the SAME `attempted` Signal path as a built-in grade
// — it records and (renderer-caller) wakes the agent exactly like a quiz, so the grade is
// indistinguishable downstream. The extension graderType is a route param; the Item's frozen graderType
// enum stays deterministic (a cloze Item). An UNINSTALLED graderType is Refused (no self-grant).
describe("gradeExtensionAttempt through Dispatch (an installed grader grades an attempt)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tuitor-ext-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const HINTS = [
    { level: 1, text: "h1" },
    { level: 2, text: "h2" },
    { level: 3, text: "h3" },
  ];
  // A cloze Item the regex extension grader admits (bodyFormats: ["cloze"]). Its frozen graderType is
  // deterministic (the only graderType GRADER_FORMATS pairs with cloze); the extension type rides the route.
  const CLOZE = { format: "cloze" as const, text: "say ___", blanks: ["ok"] };

  // Seed a track/session/concept/activity and one proposed cloze Item, then install the extension and
  // await its grader callable so the route can resolve it synchronously (warm() is fire-and-forget).
  async function seed() {
    writeFileSync(join(dir, "tuitor.extension.json"), JSON.stringify(manifest()));
    writeFileSync(join(dir, "grader.js"), GRADER_SRC);
    writeFileSync(join(dir, "venn.js"), VENN_SRC);
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const S = "s";
    const call = (m: string, p: unknown, t: number, id: string) =>
      d.handle(req(m, p, t, id, S, "renderer"));
    call("openTrack", { id: "t", topic: "Rust", session: S }, 1000, "0");
    call("openSession", { id: S, track: "t" }, 1001, "1");
    call("upsertConcept", { id: "c", label: "C", track: "t", prereqs: [], session: S }, 1002, "2");
    call("openActivity", { id: "a", session: S, kind: "quiz" }, 1003, "3");
    call(
      "propose",
      {
        proposal: {
          id: "i",
          graderType: "deterministic",
          prompt: "say what?",
          body: CLOZE,
          hints: HINTS,
          artifactRef: { artifact: "prefab", name: "quiz", props: {} },
          conceptLinks: ["c"],
          activityId: "a",
        },
        session: S,
      },
      1004,
      "4",
    );
    d.handle(req("installExtension", { path: dir }, 1005, "5", undefined, "renderer"));
    await d.loadExtensions();
    return { d, S };
  }

  test("an installed grader grades an attempt to a correct GradeReport (matching → good)", async () => {
    const { d, S } = await seed();
    const res = d.handle(
      req(
        "gradeExtensionAttempt",
        {
          item: "i",
          graderType: "regex",
          activity: "a",
          response: "ok",
          hintsUsed: 0,
          context: "lesson",
        },
        2000,
        "g1",
        S,
        "renderer",
      ),
    );
    expect(res.result.outcome).toBe("ok");
    if (res.result.outcome === "ok") {
      expect((res.result.value as { grade: string }).grade).toBe("good");
    }
  });

  test("a non-matching attempt grades again (the extension owns correctness)", async () => {
    const { d, S } = await seed();
    const res = d.handle(
      req(
        "gradeExtensionAttempt",
        {
          item: "i",
          graderType: "regex",
          activity: "a",
          response: "wrong",
          hintsUsed: 0,
          context: "lesson",
        },
        2000,
        "g1",
        S,
        "renderer",
      ),
    );
    expect(res.result.outcome === "ok" && (res.result.value as { grade: string }).grade).toBe(
      "again",
    );
  });

  test("an uninstalled graderType is Refused — the agent cannot self-grant a grader", async () => {
    const { d, S } = await seed();
    const res = d.handle(
      req(
        "gradeExtensionAttempt",
        {
          item: "i",
          graderType: "ghost",
          activity: "a",
          response: "ok",
          hintsUsed: 0,
          context: "lesson",
        },
        2000,
        "g1",
        S,
        "renderer",
      ),
    );
    expect(res.result.outcome).toBe("refusal");
    if (res.result.outcome === "refusal") {
      expect(res.result.refusal.reason).toContain("no installed extension grader");
    }
  });

  test("an extension grade WAKES the agent like a quiz (deterministic adapter, not judged-deferred)", async () => {
    const { d, S } = await seed();
    const got: Digest[] = [];
    d.subscribe(S, (dg) => got.push(dg));
    d.handle(
      req(
        "gradeExtensionAttempt",
        {
          item: "i",
          graderType: "regex",
          activity: "a",
          response: "ok",
          hintsUsed: 0,
          context: "lesson",
        },
        2000,
        "g1",
        S,
        "renderer",
      ),
    );
    // Flush the coalesced wake with a following inbound event, exactly like the code-attempt wake test.
    d.handle(
      req(
        "emitEvent",
        { event: { kind: "learner_message", atMs: 2100, text: "next" } },
        2100,
        "m1",
        S,
        "renderer",
      ),
    );
    const answered = got
      .flatMap((dg) => dg.summaries)
      .filter((s) => s.startsWith("quiz i answered"));
    expect(answered).toEqual(["quiz i answered correctly"]);
  });

  test("the hint cap applies to extension grades — a correct match after a hint is capped at Hard", async () => {
    const { d, S } = await seed();
    const res = d.handle(
      req(
        "gradeExtensionAttempt",
        // A matching response (would be Good), but the learner burned a hint first → capped to Hard,
        // exactly as every built-in deterministic grade caps (pedagogy-in-preconditions, server-side).
        {
          item: "i",
          graderType: "regex",
          activity: "a",
          response: "ok",
          hintsUsed: 1,
          context: "lesson",
        },
        2000,
        "g1",
        S,
        "renderer",
      ),
    );
    expect(res.result.outcome).toBe("ok");
    if (res.result.outcome === "ok") {
      expect((res.result.value as { grade: string }).grade).toBe("hard");
    }
  });
});

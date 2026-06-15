import { describe, expect, test } from "bun:test";
import {
  contributedCapabilities,
  EXTENSION_API_VERSION,
  EXTENSION_MANIFEST_VERSION,
  ExtensionApiRange,
  ExtensionGraderDecl,
  ExtensionManifest,
  ExtensionSceneNodeDecl,
  InstalledExtension,
} from "@tuitor/schemas";

// Extension manifest v1 (roadmap 06 "The installed rung"). The install-unit descriptor a third
// party ships, parseable without executing any module — the loader reads it, scans the modules, and
// shows the human before any code runs. Freeze discipline: contributions are additive, an unknown
// kind still fails parse, the capability set is DERIVED (the manifest cannot lie about what it
// touches).

function makeManifest(overrides?: Record<string, unknown>): unknown {
  return {
    manifestVersion: EXTENSION_MANIFEST_VERSION,
    name: "regex-toolkit",
    version: "1.0.0",
    description: "Adds a regex Grader and a Venn scene node.",
    api: { min: 1, max: 1 },
    contributes: {
      graders: [
        {
          graderType: "regex",
          bodyFormats: ["cloze"],
          module: "./regex-grader.js",
          export: "grader",
        },
      ],
      sceneNodes: [
        {
          type: "venn",
          module: "./venn-node.js",
          rendererExport: "render",
          outlineExport: "outline",
        },
      ],
    },
    ...overrides,
  };
}

describe("ExtensionManifest — the happy path round-trips", () => {
  test("a manifest contributing a grader + a scene node parses", () => {
    const m = ExtensionManifest.parse(makeManifest());
    expect(ExtensionManifest.parse(m)).toEqual(m);
  });

  test("an empty contributes block parses (an extension may contribute nothing yet)", () => {
    expect(ExtensionManifest.safeParse(makeManifest({ contributes: {} })).success).toBe(true);
  });
});

describe("ExtensionManifest — every required field, omitted, is refused", () => {
  for (const field of ["manifestVersion", "name", "version", "description", "api", "contributes"]) {
    test(`omitting ${field} is refused`, () => {
      const { [field]: _dropped, ...rest } = makeManifest() as Record<string, unknown>;
      expect(ExtensionManifest.safeParse(rest).success).toBe(false);
    });
  }
});

describe("ExtensionManifest — the freeze posture (additive only, closed shapes)", () => {
  test("the wrong manifest version is refused", () => {
    expect(ExtensionManifest.safeParse(makeManifest({ manifestVersion: 2 })).success).toBe(false);
  });

  test("an empty description is refused (it is the install-ledger label)", () => {
    expect(ExtensionManifest.safeParse(makeManifest({ description: "" })).success).toBe(false);
  });

  test("an unknown contribution kind fails parse (contributes is strict)", () => {
    expect(
      ExtensionManifest.safeParse(makeManifest({ contributes: { sandboxes: [] } })).success,
    ).toBe(false);
  });

  test("an unknown top-level field fails parse (the manifest is strict)", () => {
    expect(ExtensionManifest.safeParse(makeManifest({ trust: "blessed" })).success).toBe(false);
  });
});

describe("ExtensionGraderDecl — bound to the frozen body-format set", () => {
  test("a grader declaring a known body format parses", () => {
    expect(
      ExtensionGraderDecl.safeParse({
        graderType: "regex",
        bodyFormats: ["cloze", "mcq"],
        module: "./g.js",
        export: "grader",
      }).success,
    ).toBe(true);
  });

  test("a grader declaring an unknown body format is refused", () => {
    expect(
      ExtensionGraderDecl.safeParse({
        graderType: "regex",
        bodyFormats: ["sql"],
        module: "./g.js",
        export: "grader",
      }).success,
    ).toBe(false);
  });

  test("a grader with no body formats is refused (it must admit at least one)", () => {
    expect(
      ExtensionGraderDecl.safeParse({
        graderType: "regex",
        bodyFormats: [],
        module: "./g.js",
        export: "grader",
      }).success,
    ).toBe(false);
  });
});

describe("ExtensionSceneNodeDecl — both renderer and outline are required (degradation lands)", () => {
  test("a node missing its outline export is refused", () => {
    expect(
      ExtensionSceneNodeDecl.safeParse({
        type: "venn",
        module: "./v.js",
        rendererExport: "render",
      }).success,
    ).toBe(false);
  });
});

describe("ExtensionApiRange — the version handshake the loader enforces", () => {
  test("min > max is a parse error (a malformed range, not a runtime surprise)", () => {
    expect(ExtensionApiRange.safeParse({ min: 2, max: 1 }).success).toBe(false);
  });

  test("a single-version range parses", () => {
    expect(ExtensionApiRange.safeParse({ min: 1, max: 1 }).success).toBe(true);
    expect(EXTENSION_API_VERSION).toBe(1);
  });
});

describe("contributedCapabilities — derived, so the manifest cannot lie", () => {
  test("derives the cap set from which contributes.* are present", () => {
    const m = ExtensionManifest.parse(makeManifest());
    expect(contributedCapabilities(m).sort()).toEqual(["graders", "scene-nodes"]);
  });

  test("an empty contributes block derives no capabilities", () => {
    const m = ExtensionManifest.parse(makeManifest({ contributes: {} }));
    expect(contributedCapabilities(m)).toEqual([]);
  });

  test("an empty contribution array derives no capability for that kind", () => {
    const m = ExtensionManifest.parse(makeManifest({ contributes: { graders: [] } }));
    expect(contributedCapabilities(m)).toEqual([]);
  });
});

describe("InstalledExtension — the stored install-ledger row", () => {
  function makeRow(overrides?: Record<string, unknown>): unknown {
    return {
      id: "regex-toolkit@1.0.0",
      name: "regex-toolkit",
      version: "1.0.0",
      manifest: makeManifest(),
      installedMs: 1_700_000_000_000,
      enabled: true,
      ...overrides,
    };
  }

  test("a stored row round-trips", () => {
    const row = InstalledExtension.parse(makeRow());
    expect(InstalledExtension.parse(row)).toEqual(row);
  });

  test("a negative installedMs is refused (the injected clock is monotonic-nonnegative)", () => {
    expect(InstalledExtension.safeParse(makeRow({ installedMs: -1 })).success).toBe(false);
  });
});

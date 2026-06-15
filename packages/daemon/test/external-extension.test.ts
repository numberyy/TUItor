import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { grade } from "../src/grader";
import { ComponentLibrary, ExtensionRegistry, type InstallConfirm, openDb } from "../src/index";

// The v1.0 exit-criterion #1 test (roadmap 06): an extension written OUTSIDE the package workspace
// registers a working Grader and scene node through the DOCUMENTED API. It loads the real reference
// extension at examples/external-extension/ — real manifest, real ES modules, the real loadModule +
// readSource (no fixture injection) — installs it, then exercises both contributions exactly as the
// daemon would. If this passes, a third party's extension works against the published surface.

const EXT_DIR = join(import.meta.dir, "..", "..", "..", "examples", "external-extension");
const ACCEPT: InstallConfirm = () => true;

describe("examples/external-extension — the documented API works end to end (exit #1)", () => {
  test("installs the real out-of-repo extension and registers both contributions at the installed rung", async () => {
    const db = openDb(":memory:");
    const library = new ComponentLibrary(db, () => 1000, false);
    const reg = new ExtensionRegistry(db, library, () => 1000); // real loadModule + readSource

    const result = await reg.install(EXT_DIR, ACCEPT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.extension.id).toBe("external-extension@1.0.0");

    // Both capability artifacts landed at the installed rung (the human's install act vouched for them).
    expect(library.rungOf("ext:regex@1.0.0")).toBe("installed");
    expect(library.rungOf("ext:venn@1.0.0")).toBe("installed");
  });

  test("the extension Grader grades a cloze attempt to a correct GradeReport through the one seam", async () => {
    const db = openDb(":memory:");
    const reg = new ExtensionRegistry(db, new ComponentLibrary(db, () => 1000, false), () => 1000);
    await reg.install(EXT_DIR, ACCEPT);

    const lookup = reg.graderLookup();
    const good = grade(
      { graderType: "extension", type: "regex", response: "42", body: { blanks: ["\\d+"] } },
      lookup,
    );
    const bad = grade(
      { graderType: "extension", type: "regex", response: "nope", body: { blanks: ["\\d+"] } },
      lookup,
    );
    expect(good.graded && good.report.fsrsGrade).toBe("good");
    expect(bad.graded && bad.report.fsrsGrade).toBe("again");
  });

  test("the extension scene node registers with a render + an outline (the renderer mounts these)", async () => {
    const db = openDb(":memory:");
    const reg = new ExtensionRegistry(db, new ComponentLibrary(db, () => 1000, false), () => 1000);
    await reg.install(EXT_DIR, ACCEPT);

    const node = reg.sceneNodeFor("venn");
    expect(node?.type).toBe("venn");
    // The daemon carries render/outline opaquely (it never renders); they are the callables the
    // renderer registers via registerExtensionSceneNodes. Both must be present — a node with no outline
    // would break the degradation-always-lands invariant, so install validates both are functions.
    expect(typeof node?.render).toBe("function");
    expect(typeof node?.outline).toBe("function");
    // Exercise the contributed callables (their renderer-side execution): a render returns styled runs,
    // the outline returns the floor text — proving the documented scene-node shape works as published.
    const data = { left: "cats", right: "dogs" };
    const render = node?.render as (n: unknown) => { text: string }[];
    const outline = node?.outline as (n: unknown) => string;
    expect(
      render(data)
        .map((c) => c.text)
        .join(""),
    ).toContain("cats");
    expect(outline(data)).toBe("venn: cats ∩ dogs");
  });
});

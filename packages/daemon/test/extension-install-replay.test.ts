import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dispatch, openDb, verify } from "../src/index";
import { req } from "./helpers";

// Replay regression for the install-ceremony routes (roadmap 06 "The installed rung"; ADR-0010).
// previewExtension/installExtension READ the filesystem (the extension dir's manifest + every
// contributed module) to build their response — an install side effect, not a byte-stable state
// transition. They are journaled inside the outer transaction like every route, so replay re-drives
// them; but the dir may be GONE (or edited) at replay time, which would diverge the disk-derived
// response. replay.ts therefore re-drives them for effect and never diffs their own response (same
// posture as startAgent). This test proves it: install a real extension dir, journal both routes,
// REMOVE the dir, then verify() the journal — without the skip, both rows diverge.

const MANIFEST = {
  manifestVersion: 1,
  name: "replay-ext",
  version: "1.0.0",
  description: "an extension installed in a recorded session, exercised by replay",
  api: { min: 1, max: 1 },
  contributes: {
    graders: [{ graderType: "rx", bodyFormats: ["cloze"], module: "grader.js", export: "g" }],
  },
};
const GRADER_SRC = `export const g = ({ response }) => ({ graded: true, report: { fsrsGrade: response === "ok" ? "good" : "again" } });`;

describe("install-bearing session — verification replay (ADR-0010)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tuitor-ext-replay-"));
    writeFileSync(join(dir, "tuitor.extension.json"), JSON.stringify(MANIFEST));
    writeFileSync(join(dir, "grader.js"), GRADER_SRC);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("previewExtension + installExtension replay ok even after the dir is removed", () => {
    const d = new Dispatch(openDb(":memory:"));
    const preview = d.handle(
      req("previewExtension", { path: dir }, 1000, "0", undefined, "renderer"),
    );
    expect(preview.result.outcome).toBe("ok");
    const install = d.handle(
      req("installExtension", { path: dir }, 1001, "1", undefined, "renderer"),
    );
    expect(install.result.outcome).toBe("ok");

    const recorded = d.journal.all();
    // Remove the dir: a later replay machine has no filesystem the recording was built against.
    rmSync(dir, { recursive: true, force: true });
    // The journal still replays byte-identically — the two install routes are re-driven for effect but
    // their disk-derived responses are not diffed (the skip in replay.ts). Without that skip this is RED.
    expect(verify(recorded).ok).toBe(true);
  });
});

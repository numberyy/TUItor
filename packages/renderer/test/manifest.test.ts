import { expect, test } from "bun:test";
import { Manifest } from "@tuitor/schemas";
import { editorPrefab } from "../src/prefabs/editor";
import { exitTicketPrefab } from "../src/prefabs/exitticket";
import { flashcardPrefab } from "../src/prefabs/flashcard";
import { markdownPrefab } from "../src/prefabs/markdown";
import { outputPrefab } from "../src/prefabs/output";
import { quizPrefab } from "../src/prefabs/quiz";
import { ratifyPrefab } from "../src/prefabs/ratify";
import { statusBarPrefab } from "../src/prefabs/statusbar";

// Every Prefab ships a manifest v1 object (ADR-0021): data, parseable without running the
// module's code. These assert the manifests are real and conform — the trust decision, the
// review UI, and the Floor all read the manifest before any code is trusted (plans/09 §2).

const ALL = [
  markdownPrefab,
  quizPrefab,
  flashcardPrefab,
  ratifyPrefab,
  statusBarPrefab,
  exitTicketPrefab,
  editorPrefab,
  outputPrefab,
];

test("every Prefab manifest parses against Manifest v1", () => {
  for (const def of ALL) {
    expect(() => Manifest.parse(def.manifest)).not.toThrow();
  }
});

test("no Prefab requests a capability beyond `none` (anything more needs the installed rung)", () => {
  for (const def of ALL) {
    expect(def.manifest.capabilities).toEqual(["none"]);
  }
});

test("every Prefab description is a non-empty Floor source sentence", () => {
  for (const def of ALL) {
    expect(def.manifest.description.length).toBeGreaterThan(0);
  }
});

test("a manifest with a capability beyond `none` is still structurally valid (rung is enforced at Dispatch, not the schema)", () => {
  // The schema carries the request; the installed-rung rule lives at Dispatch. So a `tools`
  // request parses here — it would be refused at mount, not at parse.
  const requesting = { ...markdownPrefab.manifest, capabilities: ["tools" as const] };
  expect(() => Manifest.parse(requesting)).not.toThrow();
});

import { expect, test } from "bun:test";
import { type MountArtifact, PREFAB_PROPS_SCHEMAS, type RunResult } from "@tuitor/schemas";
import { PREFAB_NAMES, prefabPropsSchema, resolveArtifact } from "../src/registry";
import { Shell } from "../src/shell";
import { ScriptedClient, setupRenderer } from "./helpers";

// Registry tests (live-session loop design §3): every prefab name resolves to a mounter, an unknown
// name / bad props / a non-prefab kind degrade to a Floor (a visible card, never a crash), and a
// resolved mounter actually mounts through Shell.mount. No tokens, no socket — props are validated
// against the schema-package component schemas, the same check the live driver leans on.

const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];

const RUN_RESULT: RunResult = {
  version: 1,
  ok: true,
  output: "hello",
  value: "42",
  truncated: false,
  provenance: { sessionId: "s1", tainted: false },
};

// One valid props record per registered name — the wire shape the daemon delivers. Keyed by name so
// the "every prefab resolves" test is exhaustive against PREFAB_NAMES (a new prefab without an entry
// here fails the coverage assertion, never silently).
const VALID: Record<string, Record<string, unknown>> = {
  markdown: { text: "# hi\n\nbody" },
  quiz: {
    item: "i1",
    activity: "a1",
    prompt: "p",
    context: "lesson",
    hints: HINTS,
    mode: { format: "mcq", options: ["a", "b"], answerIndex: 1 },
  },
  flashcard: {
    item: "i1",
    activity: "a1",
    front: "f",
    back: "b",
    context: "lesson",
    hints: HINTS,
  },
  editor: {
    item: "i1",
    activity: "a1",
    prompt: "p",
    context: "lesson",
    hints: HINTS,
    shape: "predict_output",
    source: "1+1",
    language: "js",
  },
  ratify: { item: "i1", prompt: "keep?", preview: "MCQ · p" },
  statusbar: { mastery: [{ concept: "move", mastery: 0.5 }], reviewDebt: 3 },
  exitticket: { session: "s1", items: [{ item: "i1", prompt: "p" }] },
  output: { source: "1+1", language: "js", result: RUN_RESULT },
  scene: {
    scene: {
      version: 1,
      root: {
        type: "chart",
        id: "c",
        kind: "line",
        series: [{ name: "loss", points: [8, 6, 4, 2] }],
      },
    },
  },
  hint: { text: "a hint card" },
  "explain-back": {
    verdictId: 7,
    prompt: "explain closures",
    response: "a closure captures variables",
    notes: "close, but mention the environment",
    misconceptions: ["scope_vs_closure"],
  },
  "worked-example": {
    item: "i1",
    activity: "a1",
    context: "lesson",
    hints: HINTS,
    version: 1,
    prompt: "factor x^2 - 5x + 6",
    steps: [
      { content: "find two numbers that multiply to 6 and add to -5" },
      { content: "they are -2 and -3", predict: { predictPrompt: "what two numbers?" } },
    ],
  },
  "execution-stepper": {
    version: 1,
    source: "let x = 1\nx = x + 1",
    language: "js",
    frames: [
      { currentLine: 1, stack: [{ func: "main", vars: [{ name: "x", value: "1" }] }] },
      { currentLine: 2, stack: [{ func: "main", vars: [{ name: "x", value: "2" }] }] },
    ],
  },
  "animation-transport": {
    version: 1,
    scene: {
      version: 1,
      root: { type: "text", id: "t", spans: [{ text: "frame" }] },
      steps: [
        { name: "one", patch: [{ op: "replace", path: "/root/spans/0/text", value: "next" }] },
      ],
    },
  },
  "manipulable-param": {
    version: 1,
    scene: { version: 1, root: { type: "text", id: "t", spans: [{ text: "base" }] } },
    params: [{ id: "k", label: "slope", min: 0, max: 2, step: 1, value: 1 }],
    bindings: [
      { param: "k", at: 2, patch: [{ op: "replace", path: "/root/spans/0/text", value: "steep" }] },
    ],
  },
  "overview-map": {
    version: 1,
    title: "course",
    nodes: [
      { id: "a", label: "Intro" },
      { id: "b", label: "Core" },
    ],
    edges: [{ from: "a", to: "b" }],
    youAreHere: "a",
    plan: [
      { concept: "c-a", label: "Intro", status: "done" },
      { concept: "c-b", label: "Core", status: "in_progress" },
    ],
  },
};

async function freshShell(): Promise<{ shell: Shell; dispose: () => void }> {
  const { renderer } = await setupRenderer(80, 16);
  const shell = new Shell(renderer, new ScriptedClient(), { mode: "alternate-screen" });
  return { shell, dispose: () => renderer.destroy() };
}

test("every registered prefab name resolves and mounts (no Floor)", async () => {
  // The valid-props table must cover the registry exactly — a new prefab without a fixture is a hole.
  expect(new Set(Object.keys(VALID))).toEqual(new Set(PREFAB_NAMES));
  for (const name of PREFAB_NAMES) {
    const artifact: MountArtifact = { kind: "prefab", name, props: VALID[name] ?? {} };
    const resolved = resolveArtifact(artifact);
    expect(resolved.floored).toBe(false);
    const { shell, dispose } = await freshShell();
    try {
      const { renderable } = resolved.mountOn(shell, "flow");
      expect(renderable.id).toBeTruthy();
    } finally {
      dispose();
    }
  }
});

test("an unknown prefab name resolves to a Floor naming the miss", async () => {
  const resolved = resolveArtifact({ kind: "prefab", name: "nope", props: {} });
  expect(resolved.floored).toBe(true);
  expect(resolved.reason).toContain('unknown prefab "nope"');
  // The Floor still mounts — a visible card, never a crash.
  const { shell, dispose } = await freshShell();
  try {
    expect(() => resolved.mountOn(shell, "flow")).not.toThrow();
  } finally {
    dispose();
  }
});

test("a known prefab with invalid props resolves to a Floor (props validated, not crashed)", async () => {
  // quiz with no prompt and a malformed mode — the props parse fails, so it Floors rather than
  // mounting a half-formed widget or throwing inside the prefab.
  const resolved = resolveArtifact({
    kind: "prefab",
    name: "quiz",
    props: { item: "i1", mode: { format: "mcq" } },
  });
  expect(resolved.floored).toBe(true);
  expect(resolved.reason).toContain("props invalid");
  const { shell, dispose } = await freshShell();
  try {
    expect(() => resolved.mountOn(shell, "flow")).not.toThrow();
  } finally {
    dispose();
  }
});

test("animation-transport with autoplayMs: 0 mounts (step-only), it does not Floor", async () => {
  // Regression: the agent passes autoplayMs:0 to mean "no autoplay". The daemon mounts props opaquely
  // (canvas.ts), so the value only meets its schema here — a `.positive()` constraint floored the whole
  // animation with "props invalid". The transport already treats 0 as off, so the schema accepts it.
  const artifact: MountArtifact = {
    kind: "prefab",
    name: "animation-transport",
    props: { ...(VALID["animation-transport"] ?? {}), autoplayMs: 0 },
  };
  const resolved = resolveArtifact(artifact);
  expect(resolved.floored).toBe(false);
  const { shell, dispose } = await freshShell();
  try {
    const { renderable } = resolved.mountOn(shell, "flow");
    expect(renderable.id).toBeTruthy();
  } finally {
    dispose();
  }
});

test("a non-prefab artifact (a scene) resolves to a Floor — resolveArtifact is the prefab door", async () => {
  const scene: MountArtifact = {
    kind: "scene",
    scene: { version: 1, root: { type: "text", id: "t", spans: [{ text: "x" }] } },
  };
  const resolved = resolveArtifact(scene);
  expect(resolved.floored).toBe(true);
  expect(resolved.reason).toContain("cannot mount a scene");
});

test("a generated_component resolves to a Floor (v0.1 has no def for it, never a crash)", async () => {
  const resolved = resolveArtifact({ kind: "generated_component", name: "Foo", version: "1.0.0" });
  expect(resolved.floored).toBe(true);
  expect(resolved.reason).toContain("generated_component");
});

// Single source of truth (mount-props deepening): the daemon validates a mount's props against
// PREFAB_PROPS_SCHEMAS before any pedagogy precondition runs; the renderer re-checks on the live path.
// Both MUST use the IDENTICAL schema object per name, or a mount the daemon admits could still floor at
// the renderer (the divergence this whole change closes). These two tests fail the moment a prefab is
// added to one side only, or the registry sources a props schema that is not the shared object.
test("PREFAB_PROPS_SCHEMAS keys are exactly the registry's PREFAB_NAMES (no one-sided prefab)", () => {
  expect(new Set(Object.keys(PREFAB_PROPS_SCHEMAS))).toEqual(new Set(PREFAB_NAMES));
});

test("the registry validates each prefab with the SAME object the daemon does (object-identity)", () => {
  for (const name of PREFAB_NAMES) {
    expect(prefabPropsSchema(name)).toBe(PREFAB_PROPS_SCHEMAS[name]);
  }
});

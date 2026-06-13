import { BoxRenderable, fg, type StyledText, TextRenderable } from "@opentui/core";
import type { ComponentFactory, ComponentHost } from "../../src/plugin-host";

// Scripted/fixture Generated Components — the zero-token test driver for the PluginHost (STEP A),
// mirroring the scripted-agent pattern (scripted.ts): deterministic in-repo modules the tests load
// instead of model-authored source, so the mechanical T3 infrastructure is fully exercised with no
// API key. Each is shaped exactly like a real Generated Component module — a `component` factory the
// PluginHost dynamic-imports and hands `{ ctx, container, emit, props, onFrame }`. The PluginHost's
// `load` seam is given these modules directly in unit tests; the real-import path loads this very
// file by URL so the actual `import()` is covered too.

// A component that renders cleanly: a bordered card showing its props, with one declared event wired
// to a (fake) interaction. The good-citizen baseline — mounts, emits only declared events, never throws.
export const renders: ComponentFactory = ({ ctx, container, emit, props }: ComponentHost) => {
  const card = new BoxRenderable(ctx, {
    id: "fixture-renders",
    border: true,
    width: "100%",
    flexDirection: "column",
  });
  const label = (props as { label?: string }).label ?? "fixture";
  card.add(
    new TextRenderable(ctx, {
      content: { chunks: [fg("#d4d4d4")(`rendered: ${label}`)] } as StyledText,
    }),
  );
  container.add(card);
  // A declared emission (the manifest the test pairs with this declares `ready`): renderer-attributed,
  // it reaches the sink. Called once at mount so a test can assert the declared path forwards.
  emit("ready", { label });
};

// A component that crashes at MOUNT — it throws synchronously inside the factory. The PluginHost must
// catch this and swap the Floor within one frame, reporting the crash (exit criterion 2).
export const crashesOnMount: ComponentFactory = () => {
  throw new Error("fixture crashesOnMount: deliberate mount-time failure");
};

// A component that mounts cleanly but crashes on a later FRAME — it registers per-frame work via
// host.onFrame and throws on the third frame. The PluginHost's frame-level supervisor must catch the
// throw and Floor within that frame (the "kill it mid-animation" path, exit criterion 2). Throwing on
// a chosen frame (not the first) proves the supervision survives clean frames and still catches a late throw.
export const crashesOnFrame: ComponentFactory = ({ ctx, container, onFrame }: ComponentHost) => {
  const card = new BoxRenderable(ctx, { id: "fixture-frame", border: true, width: "100%" });
  container.add(card);
  onFrame((frame) => {
    if (frame >= 3) throw new Error(`fixture crashesOnFrame: deliberate frame-${frame} failure`);
  }); // throws on the 3rd supervised frame; survives frames 1 and 2
};

// A component that emits an UNDECLARED event — it calls emit with a name its manifest never declared.
// The PluginHost must drop the emission at the seam, increment the undeclared counter, and never
// forward it to the sink (accident telemetry, ADR-0006). It also emits one declared event so the test
// can confirm the declared path still works alongside the dropped one.
export const emitsUndeclared: ComponentFactory = ({ ctx, container, emit }: ComponentHost) => {
  container.add(new BoxRenderable(ctx, { id: "fixture-undeclared", border: true, width: "100%" }));
  emit("ready", {}); // declared → forwarded
  emit("totally-made-up", { sneaky: true }); // undeclared → dropped + counted
  emit("also-not-declared", {}); // a second undeclared → counter reaches 2
};

// Provided so a test can also exercise the REAL dynamic-import path (not just the injected `load`
// seam): `import(import.meta.url)` resolves to this module, and the PluginHost's default loader can be
// pointed at a `component` export. `default` mirrors `component` so the factory-resolution order
// (component ?? default) is covered too.
export const component = renders;
export default renders;

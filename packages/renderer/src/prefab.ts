import type { BoxRenderable, RenderContext } from "@opentui/core";
import { MANIFEST_VERSION, type Manifest } from "@tuitor/schemas";
import type { DispatchClient } from "./client";

// A Prefab (CONTEXT: Prefab) is a hand-written widget at the top rung of the trust ladder
// (ADR-0021): same manifest schema as every artifact, but in v0.1 loaded as a plain import
// behind the Canvas — a shortcut, not a second mechanism. Each Prefab module exports a
// PrefabDef: the manifest (data, parseable without running the code) plus a `mount` that
// builds the renderable. `mount` is handed its props, the RenderContext (the opentui
// renderer), and the DispatchClient — the only path to learner memory. A Prefab decides
// nothing pedagogical; it renders, and on interaction it asks Dispatch.

export type PrefabMount<P> = {
  ctx: RenderContext;
  props: P;
  client: DispatchClient;
};

export type PrefabDef<P> = {
  manifest: Manifest;
  // Build the root renderable for these props. The shell adds the result to the transcript
  // floor or a pinned pane per Placement; the Prefab owns its own subtree and key handling.
  mount(m: PrefabMount<P>): BoxRenderable;
};

// Build a v1 manifest with the fields a Prefab always fills the same way: blessed-by-being-
// shipped provenance (untainted, no birth session — Prefabs predate any session), no
// capability requests (a Prefab requests nothing beyond `none`; anything more needs the
// installed rung, enforced at Dispatch). The `description` is the Floor's source text
// (ADR-0007), so callers pass a real plain-English sentence.
export function prefabManifest(args: {
  name: string;
  description: string;
  propsSchema: Record<string, unknown>;
  events: Manifest["events"];
}): Manifest {
  return {
    manifestVersion: MANIFEST_VERSION,
    name: args.name,
    version: "1.0.0",
    description: args.description,
    propsSchema: args.propsSchema,
    events: args.events,
    capabilities: ["none"],
    provenance: { sessionId: "harness", tainted: false },
  };
}

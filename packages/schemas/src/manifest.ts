import { z } from "zod";
import { Provenance } from "./common";

// Artifact manifest v1 (plans/09 part 2). One shape for every artifact on the trust
// ladder; in v0.1 it is carried by Prefabs (ADR-0021) even though no T3 exists. The
// manifest is data, fully parseable without executing the module. Capability requests
// beyond `none` require the `installed` rung — that rule is enforced at Dispatch, not
// here; the schema only carries the request.

export const MANIFEST_VERSION = 1;

export const Capability = z.enum([
  "none",
  "tools",
  "prefabs",
  "graders",
  "scene-nodes",
  "skill-packs",
  "themes",
  "wake-policies",
]);
export type Capability = z.infer<typeof Capability>;

export const DeclaredEvent = z.object({
  name: z.string(),
  // JSON Schema for the payload, carried as data (not Zod source).
  payloadSchema: z.record(z.string(), z.unknown()),
});
export type DeclaredEvent = z.infer<typeof DeclaredEvent>;

export const Manifest = z.object({
  manifestVersion: z.literal(MANIFEST_VERSION),
  name: z.string(),
  version: z.string(),
  // One plain-English sentence — this is the Floor's source text (ADR-0007), so it is
  // required and must describe what the learner would have seen.
  description: z.string().min(1),
  // JSON Schema for the component's props (data, not Zod source).
  propsSchema: z.record(z.string(), z.unknown()),
  events: z.array(DeclaredEvent),
  capabilities: z.array(Capability),
  provenance: Provenance.extend({ prompt: z.string().optional() }),
});
export type Manifest = z.infer<typeof Manifest>;

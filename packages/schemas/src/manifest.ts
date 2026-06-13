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

// One step of the bless-pipeline functional check (v0.3 prereqs §1, ADR-0019). The admission gate
// replays these against an offscreen-mounted component: `emit` names an event the harness feeds the
// component, `payload` is its data, and `expectEmit` — when present — is the event the component is
// expected to emit back. An undeclared emission during the sequence is a hard reject. All data, so
// the manifest stays parseable without executing the module.
export const AdmissionInteraction = z.object({
  emit: z.string(),
  payload: z.unknown(),
  expectEmit: z.string().optional(),
});
export type AdmissionInteraction = z.infer<typeof AdmissionInteraction>;

// The scripted interaction sequence the bless functional check drives (v0.3 prereqs §1). Optional:
// no admissionTest means the component trivially passes the functional check (render-only).
export const AdmissionTest = z.object({
  interactions: z.array(AdmissionInteraction),
});
export type AdmissionTest = z.infer<typeof AdmissionTest>;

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
  // The bless functional check's scripted interactions (v0.3 prereqs §1). Optional — absent means
  // a render-only component that trivially passes the functional gate. manifestVersion stays 1: the
  // field is additive, every prior v1 manifest still parses.
  admissionTest: AdmissionTest.optional(),
  provenance: Provenance.extend({ prompt: z.string().optional() }),
});
export type Manifest = z.infer<typeof Manifest>;

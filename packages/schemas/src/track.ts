import { z } from "zod";

// Stable track identity + misconception minting (adaptive-canvas scope §2 bugs H2/H3/H4). Today the
// agent invents a free-form `track`/`subject` string per turn, the daemon resolves it from the
// session, and the FK rejects it (15 proposeSyllabus FK errors, subject drift ML→Math). Stable
// curriculum identity is a prerequisite for multi-lesson teaching: a single opaque TrackHandle is
// minted once (placeTrack) and REQUIRED by every later curriculum route, so the agent threads the
// same handle instead of re-inventing prose. The handle is OPAQUE — the agent treats it as a token it
// got back, never constructs or parses it (it is the daemon's slug, minted from the agent's chosen
// LABEL not the raw learner sentence, H4). Schema-first so the daemon route and the agent tool bind to
// one shape and cannot drift. Versioned/additive.

// The opaque stable Track id. A branded string so a raw prose `track` cannot be passed where a handle
// is required without going through the daemon — the type system carries the H2 invariant. At the wire
// it is just a string (Zod validates a non-empty string); the brand is a compile-time tag the daemon
// stamps when it returns the handle and the curriculum routes demand.
export const TrackHandle = z.string().min(1).brand<"TrackHandle">();
export type TrackHandle = z.infer<typeof TrackHandle>;

// One sibling Track's Concept the placeTrack result surfaces (the cross-Track reuse payload — the same
// shape siblingTrackConcepts already returns). Carried so the agent plans against what it taught in the
// Subject without re-deriving it. `mastery` is the FSRS retrievability estimate, absent when never seen.
export const SiblingConcept = z
  .object({
    concept: z.string(),
    label: z.string(),
    track: z.string(),
    mastery: z.number().min(0).max(1).optional(),
  })
  .strict();
export type SiblingConcept = z.infer<typeof SiblingConcept>;

// The placeTrack result: the stable handle the agent threads through every later curriculum route,
// plus the Subject it landed under and the sibling Concepts for cross-Track planning. `handle` is the
// H2 fix — additive over the v0.4 placeTrack result (which returned subject/label/siblings); a reader
// that ignores `handle` still parses, and the curriculum routes that REQUIRE it are the new binding.
export const PlaceTrackResult = z
  .object({
    handle: TrackHandle,
    subject: z.string(),
    label: z.string(),
    siblings: z.array(SiblingConcept),
  })
  .strict();
export type PlaceTrackResult = z.infer<typeof PlaceTrackResult>;

// mintMisconception request (H3). The first `propose` is refused for an invented misconception tag the
// agent has no tool to create (15 refusals → retry latency tax); this is that tool. The agent mints a
// tag into a Track's controlled vocabulary BEFORE proposing an Item that references it. `track` is the
// stable handle (not prose — the same H2 invariant). `label` is the agent's chosen tag id (slug of its
// label, never the raw learner text — H4); `description` is one plain sentence of the wrong mental
// model. `session` is the birth-session the row carries for taint provenance (ADR-0020), filled by the
// agent client from the connection like every other session-bearing param.
export const MintMisconceptionParams = z
  .object({
    track: TrackHandle,
    label: z.string().min(1),
    description: z.string().min(1),
    session: z.string(),
  })
  .strict();
export type MintMisconceptionParams = z.infer<typeof MintMisconceptionParams>;

// mintMisconception result: the canonical tag id the agent then references from an Item proposal's
// misconception refs. Echoed back (rather than assumed) because the daemon owns the slug — the agent
// uses exactly what it got, closing the loop the refusal opened. `created` is false on an idempotent
// re-mint of an existing tag (the daemon upserts), so the agent can tell a fresh mint from a no-op.
export const MintMisconceptionResult = z
  .object({
    track: TrackHandle,
    tag: z.string(),
    created: z.boolean(),
  })
  .strict();
export type MintMisconceptionResult = z.infer<typeof MintMisconceptionResult>;

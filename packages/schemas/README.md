# @tuitor/schemas

The shared contract. Every other package imports these versioned Zod schemas and their
inferred types; this package has no runtime dependency but Zod.

It defines the shapes that cross the seams:

- **Signal** — the closed, versioned catalog of pedagogical facts the Registrar accepts
  (unknown kinds fail parse, which Dispatch answers with a Refusal).
- **Dispatch** — the request/response envelope every client call rides, the
  `PROTOCOL_VERSION` the handshake checks, the injected `DispatchContext` (the only clock
  `nowMs`, the calling `session`, and an optional `seed`), the **Refusal** shape (a
  structured, steering "no", never an error), and the **TaintCause** journaled when a
  session is tainted (paste / ingestion / memory_out, with the offending records named). It
  also carries the large-paste heuristic the renderer's paste-taint guard reads —
  `PASTE_HEURISTIC_CHARS` and the `isLargePaste` predicate (accident-prevention, not a security
  boundary; the real boundary is the learner's review).
- **Digest** — the structured wake bundle that rouses the agent.
- **Event** — the *raw* event stream EventDigest consumes (distinct from a Signal: the
  harness emits events, the Registrar accepts Signals). A learner message plus the
  mechanical-burst kinds the wake policy coalesces.
- **Scene** — the Scene envelope restricted to the v0.1 `code` node, its JSON-Patch
  updates, the `applyScenePatch` applier (shared by the daemon Canvas's state tracking and
  the renderer's incremental updates so both agree on the post-patch tree; a non-resolving
  path or an invalid result is an error the caller turns into a Refusal, never a silent
  no-op), and the mechanical text-outline degradation for the offline rung.
- **Canvas** — the mount vocabulary: the tagged `MountArtifact` union (Prefab invocation |
  Scene | Generated Component — the third is schema-complete so the Dispatch taint check has
  a kind to refuse; no T3 renders until v0.3), and `CanvasSnapshot` / `MountState`, the
  semantic echo `snapshot` returns (artifact state as data; char cells are v0.3).
- **Manifest** — the v1 artifact manifest every Prefab carries.
- **Review** — the Conductor's I/O for offline review (doc 6 §8): `ReviewStarted` (the due
  queue size), `ReviewStep` (the Item `next` just mounted, or `done`), `JudgeDeferred` (one
  judged-Item response queued for grade-on-reconnect), and `ExitTicket` (the close-of-session
  retrieval quiz — `reviewed_well` / `struggled` / `ratified` / `empty` source).
- **Resume** — the warm/cold resume vocabulary (ADR-0013): `ResumePlan` (warm — the Session to
  re-attach plus the Canvas mounts to rebuild; or cold — a fresh Session plus the recap-quiz Items
  and why it was cold), the `DEFAULT_WARM_WINDOW_MS` window, and `RECAP_WANT` (how many Items the
  recap composes toward). Unknown mode fails parse and Dispatch Refuses.
- **Item** — the Item content schema: body per type, the required hint ladder, the
  artifact reference offline review re-mounts, Concept links, Episode anchor, taint
  provenance, and the FSRS state container.
- **GradeReport** / **Placement** — the Grader's rich output and the Canvas placement
  vocabulary.
- **Transport** — the wire vocabulary wrapping Dispatch over the Unix socket: the `Hello` /
  `Welcome` / `HandshakeRefusal` handshake frames every connection opens with,
  `MAX_FRAME_BYTES` (the largest NDJSON frame the daemon will buffer before refusing), and the
  Digest-delivery frames a subscribed client uses after the handshake — `Subscribe` (push me
  this session's Digests) and `DigestPush` (`kind: "digest"`, one Digest), how `tuitor-agent`
  is woken (ADR-0017).

Schemas are additive: new variants are appended, fields are never repurposed.

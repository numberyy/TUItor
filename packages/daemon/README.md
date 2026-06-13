# @tuitor/daemon

`tuitord` — the core service that owns all state. Renderer and agent loop are clients;
every harness call passes through one typed **Dispatch** seam. This package holds:

- **Registrar** — the one writer of Concepts, the review queue, and the Episode log. It
  records Signals and enforces the teaching rules as preconditions, never prompts
  (ADR-0005): reveal requires a prior attempt, hint escalation is server-side state,
  nothing unratified ever schedules. A rule violation returns a structured **Refusal**
  with permitted alternatives — correct behavior, never an exception. `record(signal)`
  runs exactly one SQLite transaction per Signal across the Concept graph, FSRS queue,
  and Episode/Activity log. The clock is constructor-injected (ADR-0010) — no ambient
  `Date.now`, so recorded sessions replay byte-identically.
- **Dispatch (dispatch.ts)** — the single typed front door (doc 6 §3, §7). It validates
  each request envelope and its method params against `@tuitor/schemas`, refuses an unknown
  caller / unknown method / malformed params with a structured **Refusal** (never a throw),
  enforces **Taint** before any tier logic, routes to the Registrar (Canvas/Grader/Conductor
  slot in behind the same table later), and writes the **Journal**. The clock and session
  ride the injected `DispatchContext` — no ambient `Date.now`, so one `nowMs` drives every
  timestamp a call writes. Taint is sticky with a journaled cause, idempotent, and
  propagates memory-out (ADR-0020): a read returning a tainted-origin record taints the
  reading session with zero caller cooperation; numbers never carry taint.
- **Journal (journal.ts)** — the flight recorder (ADR-0010): one row per Dispatch
  round-trip, full request + response envelopes, caller identity, timing from the injected
  clock, whole messages never stream chunks. Rotation keeps the last `KEEP_FULL` (20)
  sessions full and thins older ones to request-only; replay re-derives the dropped
  responses. The Journal stamps `recorded_ms` from the request's injected `nowMs` — that is
  the only timing carrier. The response envelope's `elapsedMs` field is reserved and is
  **always 0 in v0.1**: measuring real wall-clock latency is an ambient read that would break
  byte-identical verification replay (ADR-0010), so it is deliberately not measured. Do not
  read `elapsedMs` as response latency or wire UI/perf logic onto it.
- **replay.ts** — recorded sessions ARE the v0.1 integration suite. *Verification* re-drives
  a recording through a fresh Dispatch+Registrar and deep-equals each response (any
  divergence reported, never thrown); *playback* turns a recording into a timed, speed-scaled
  feed for UI iteration (step 5). The checked-in fixture under `test/fixtures/` is produced
  by `scripts/gen-fixture.ts` and verified in CI.
- **Grader (fsrs.ts)** — the seam mapping rich outcomes onto FSRS grades (plans/08):
  deterministic and self-asserted adapters here, judged outcomes arriving as
  agent-submitted GradeReports through the same Signal path. ts-fsrs (FSRS-6) with one
  10-minute learning step and the short-term heuristic; raw GradeReports are retained in
  full alongside the derived grade.
- **db.ts** — SQLite schema v1 as versioned migrations from 0001. Foreign keys with real
  cascades so a future `tuitor forget <track>` is a true DELETE, never a tombstone.
  Text-bearing tables carry a `birth_session` provenance column for taint (ADR-0020);
  numbers carry none. The `journal` table's `session_id` is a plain partition key, not an
  FK — a session's first calls are journaled before the session row exists. WAL for file
  DBs; tests run over `:memory:`.

- **Socket front (server.ts) + entrypoint (main.ts)** — the process side of ADR-0003: the
  daemon owns all state; the renderer, the agent loop, and the CLI are unprivileged clients
  over a Unix socket. Framing is NDJSON (one JSON object per line, chosen over length-prefix
  so frames stay greppable/diffable). Every connection opens with a protocol-version
  handshake (cross-cutting startup assertion): the first frame must be a `Hello`; a matching
  version is `Welcome`d and the connection turns ready, a mismatch / malformed Hello / any
  pre-handshake request gets a `HandshakeRefusal` then a disconnect. Ready frames are
  Dispatch envelopes handed verbatim to `Dispatch.handle`. Oversized and truncated frames are
  refused without crashing; a malformed frame mid-stream refuses that frame and keeps the
  connection. `main.ts` owns the store path (XDG data dir, `TUITOR_DATA_DIR` override for
  tests), stale-socket recovery, a pid file as the readiness signal, and clean SIGTERM/SIGINT
  shutdown (close socket, WAL checkpoint, remove pid). Two daemons racing the same socket is a
  normal outcome: one bind wins, the other probes-live and refuses to double-bind.

  **Peer-credential honesty note:** Bun 1.3 exposes no `SO_PEERCRED` on Unix sockets, so the
  daemon cannot read the connecting peer's uid in-process. The uid boundary is enforced
  entirely by filesystem permissions — the socket lives in a 0700 runtime directory we own
  and is itself chmod 0600 — so only our own uid can reach it. The kernel's enforcement of the
  directory's search bit makes this a real boundary, but it is permission-based, not a
  per-connection credential check. Do not read it as the latter. If a future Bun exposes peer
  credentials, the per-connection check slots in at handshake time.

- **Canvas (canvas.ts)** — the single mount door over the Artifact union (doc 6 §2, ADR-0007).
  tuitord owns the *policy and state* — which artifacts are mounted under which session,
  where, and (for a Scene) at what patch revision; the renderer executes the render (and, in
  v0.3, T3 code). `mount` / `patch` / `unmount` / `snapshot` ride the Dispatch envelope like
  everything else. The **taint check is a mount precondition at Dispatch**, before the Canvas
  sees the artifact (CONTEXT: "Taint is checked at Dispatch, before any Tier logic runs"): a
  tainted session runs no unreviewed code, so a fresh Generated Component is Refused — in v0.1
  only Prefabs and Scenes exist (which a tainted session may always mount, same exposure as
  data), but the check exists and is tested against a generated-component kind. `focus`
  placement is schema-valid but mounting it Refuses, naming v0.3 (render-deferred). `snapshot`
  returns the semantic echo (artifact state as data; char cells are v0.3). A handle names one
  live mount: double-mount, patch against a missing mount / missing path / non-Scene, and
  unmount of an unknown handle each Refuse, never crash.
- **EventDigest (eventdigest.ts)** — raw events in, coalesced wake-up Digests out (doc 6 §4).
  A static, versioned wake-policy table (data, pinned by a test): immediate wake for learner
  messages, coalescing windows for mechanical bursts (quiz answers and the like). It composes
  Digests (Zod objects, never prose) from the raw event stream plus Registrar records. No
  ambient clock (ADR-0010): events carry their own time and window closure is driven by the
  next event or an injected `tick(nowMs)`. No struggle derivation yet (v0.2).

- **Digest delivery (dispatch.ts + server.ts)** — the seam that wakes the agent (doc 6 §4;
  ADR-0017). The `emitEvent` Dispatch method feeds a session's per-session EventDigest and
  pushes any produced Digest to the session's subscriber. A client subscribes by sending a
  `Subscribe` frame after the handshake; the socket front registers that connection as the
  session's `DigestSink` and pushes `DigestPush` frames (distinguished from Dispatch responses
  by `kind: "digest"`) down the same connection, clearing the sink on disconnect. Wakes
  produced while no subscriber is attached are **queued and flushed on subscribe**, so a
  Digest survives the agent's spawn-up window and its respawn gap (warm-resume) rather than
  being silently lost. A review session never subscribes — its Digests queue and are discarded
  when the session ends, which is correct (doc 6 §8 decision 5). Digest pushes are not
  separately journaled: they are reproducible from the journaled `emitEvent` calls, so
  verification replay re-derives them deterministically.

- **Sessions (sessions.ts)** — the warm/cold resume coordinator (ADR-0013; doc 7 §1). Given a
  Track it decides, against the injected clock and the configurable warm window (default ~4h,
  `TUITOR_WARM_WINDOW_MS`), whether to resume **warm** (the latest Session is still open and was
  idle no longer than the window — re-attach it exactly, handing back the Canvas mounts to rebuild)
  or **cold** (a closed/absent prior Session, or the window lapsed — open a fresh Session and
  compose a recap quiz from due + recent Items, the retrieval bookend to the exit ticket). The
  boundary is inclusive-warm. Dispatch stamps each Session's last-activity time from the injected
  clock on every session-bearing call (the `last_activity_ms` column, migration 0003), so idle is
  measured against real activity, not just open time — and the whole decision replays byte-stably.
  The `learnTrack` route is the create-or-reopen entry `tuitor learn` rides; `resumeTrack` answers
  the bare-`tuitor` resume with a `ResumePlan`.
- **Conductor (conductor.ts)** — the offline review driver (doc 6 §8). It also composes the
  cold-resume **recap quiz** (`recapQueue` / the `startRecap` route: due-first then recent, driving
  the same next/submit/finish machinery as review) and the lesson-close **exit ticket**
  (`closeSessionWithTicket`: the Items newly ratified this sitting — the bookend to the recap — or
  an empty ticket when nothing was learned). When no agent is
  attached, the renderer drives review through four Dispatch calls — `startReview` /
  `reviewNext` / `reviewSubmit` / `reviewFinish` — and the Conductor owns everything between:
  it picks due Items via the Registrar and **interleaves** them across related Concepts
  (consecutive Items never share a Concept while a due alternative exists; it degrades
  gracefully, never deadlocks, when all due Items share one Concept), mounts each Item's
  stored `artifactRef` through the Canvas, grades the offline-gradeable ones (deterministic +
  self-asserted) through the Registrar's `record` (which reschedules via FSRS), queues judged
  Items for grade-on-reconnect, applies the stop rule, and composes the **exit ticket** at
  session close (reviewed-well Items first, struggled as the fallback, empty when nothing is
  eligible). Live review state is in-memory, keyed by session; the **judge-deferred queue is
  a SQLite table** (migration 0002) so it survives a daemon restart — queued, never dropped.
  The clock is injected (ADR-0010): a recorded review session replays byte-stably. Submitting
  for any Item other than the one `next` mounted is a structured **Refusal**, never a misgrade;
  a scene-ref Item that cannot be resolved offline (v0.1 stores no Scenes by id) degrades —
  skipped, the queue advances, never a crash.

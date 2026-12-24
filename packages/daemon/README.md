# @tuitor/daemon

`tuitord` — the core service that owns all state. The screen, the tutor process and the MCP server
are clients; every call passes through one typed **Dispatch** seam.

- **main.ts** — the daemon process: one daemon per data dir (a startup lock and a pid file), the
  socket, and on start the archive of a database from before v0.5.0 (renamed to
  `tuitor-2026-07.db`; an existing archive is never overwritten — the daemon stops and says so).
  The daemon's stderr goes to `run/tuitord.log`; when a spawned daemon does not start, the CLI
  shows that log.
- **db.ts** — the SQLite store (WAL) and its migrations: Tracks, Sessions, Concepts, Turns (the
  record of a course, with the cards' FSRS state on their rows) and the Journal.
- **Registrar (registrar.ts)** — the one writer of learner memory. It records the tutor's turns and
  the learner's replies, makes and reschedules cards, adds re-tests, and answers the reads every
  screen is built from (`trackState`, `skillMap`, `tracks`, `dueCards`). The clock is injected
  (ADR-0010) — no ambient `Date.now`, so recorded sessions replay byte-identically.
- **turn-rules.ts** — the teaching rules as pure functions over a Track's rows: the phase, each
  Concept's Level, which cards come back, and the reason a tutor turn is refused (a placement question
  may not explain; a level needs two right answers, one of them unprompted; a re-test or review miss
  lowers it). Also the code-question test harness (`testSource`), which captures the built-ins the
  tests use before the learner's code runs.
- **Dispatch (dispatch.ts)** — the single front door. It validates each envelope and its params,
  refuses an unknown caller, method or shape with a structured **Refusal** (never a throw), checks
  which callers may use a route, runs the route in one transaction with its **Journal** row, and only
  then pushes the Digest to the tutor process and the new state to the live screen.
- **Journal (journal.ts)** — the flight recorder: one row per Dispatch round-trip that can change the
  record (refusals too, not reads), with full request and response envelopes, in a session that exists:
  so a forget leaves no row, and it deletes each row that names its Track. Rotation keeps
  the last 20 sessions full and thins older ones to request-only.
  `elapsedMs` is always 0: measuring wall-clock latency would break byte-identical replay.
- **replay.ts** — verification re-drives a recording through a fresh Dispatch and deep-equals each
  response (any divergence reported, never thrown). The fixture under `test/fixtures/` is produced
  by `scripts/gen-fixture.ts` and verified in CI.
- **fsrs.ts** — `schedule`: ts-fsrs (FSRS-6) for the cards.
- **Sandbox (sandbox.ts, sandbox-worker.ts)** — `run_code`: QuickJS compiled to WASM on a Worker
  thread, with a cycle budget, a time limit, a memory cap and a text cap. Each run has a WASM instance
  of its own. The WASM sandbox is the boundary; the caps are hygiene.
- **server.ts** — the Unix socket (in a 0700 dir, the node 0600), the protocol handshake, and the
  two push topics.
- **agent-supervisor.ts** — spawns the per-session `tuitor-agent` child by path and restarts an
  unexpected exit under a capped backoff; after a crash loop it gives up and tells the live screen.

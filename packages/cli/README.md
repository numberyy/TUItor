# @tuitor/cli

`tuitor` — the command-line client. It is a thin **Dispatch** client over the daemon's Unix
socket (ADR-0003): it never owns state, it connects to `tuitord` and sends envelopes.

- **client.ts** — connect-or-spawn plumbing. It probes the socket; if no daemon answers, it
  spawns `tuitord` detached (the daemon is a shared service that outlives the CLI invocation),
  waits for readiness (pid file + a socket that accepts a connection — polled, never slept on
  a fixed timer), then completes the protocol-version handshake. `call()` sends one Dispatch
  envelope and awaits its framed response; the response is parsed against the schema so a
  corrupt frame is a typed error, never a silent wrong shape. A handshake refusal (version
  mismatch) surfaces as a thrown error carrying the daemon's reason.
- **index.ts** — the command surface. `tuitor learn "<topic>"` creates or reopens a Track and
  opens this sitting's Session; `tuitor` (bare) resumes — warm (restore the sitting) or cold (a
  fresh Session opening with a recap quiz), the daemon deciding against the warm window;
  `tuitor ping` is the health check; `tuitor --help` is honest about what exists this phase. The
  socket `Caller` adapter wraps a connection in the flow's request/response seam.
- **flow.ts** — the learn/resume orchestration, written over a small `Caller` seam so it is driven
  in-process in tests exactly as it runs over the socket (no terminal, no tokens). `learn` runs the
  create-or-reopen + Syllabus propose→ratify sequence; `resume` threads the daemon's warm/cold
  `ResumePlan` and `describeResume` renders the line the CLI prints. The clock and id minters are
  injected; all of pedagogy and the warm/cold decision stay daemon-side. The live lesson loop
  (spawning the renderer; the daemon spawning the agent) is the interactive-TUI surface that grows
  on this spine.

# @tuitor/cli

`tuitor` — the command-line client. It is a thin **Dispatch** client over the daemon's Unix socket
(ADR-0003): it never owns state, it connects to `tuitord` and sends envelopes.

- **client.ts** — connect-or-spawn: probe the socket; if no daemon answers, spawn `tuitord` detached
  and wait for readiness (pid file + a socket that accepts — polled, never a fixed sleep), then the
  protocol handshake. `call()` sends one envelope and parses its response; the live-screen pushes on
  the same connection go to their own queue.
- **index.ts** — the command surface (`tuitor --help`): home, `learn`, `ask`, `resume`, `review`,
  `model`, `forget`, `login`/`logout`/`whoami`, `doctor`, `mcp`, `ping`, `stop`.
- **flow.ts** — the learn/ask orchestration over a small `Caller` seam, driven in-process in tests
  exactly as it runs over the socket: the Track id and clean title from the learner's words,
  steering into an existing Track, and the cleanup of a quick ask that recorded nothing.
- **live.ts** — the live session: the screen in this process, subscribed to the daemon's live
  pushes; Tab moves focus between the composer, the code editor and the bare-key state.
- **review.ts** — `tuitor review`, offline and zero-token.
- **screen.ts** — the renderers that own the terminal, one at a time, and the recording of a session.
- **mcp.ts** — the learner-model MCP server over stdio: `get_due_reviews` and `get_learner_profile`,
  read-only, as the `mcp` caller.
- **auth.ts / doctor.ts / stop.ts** — sign-in, the health report, and stopping the daemon.

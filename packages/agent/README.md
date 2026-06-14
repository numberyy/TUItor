# @tuitor/agent

`tuitor-agent` — the AI loop's process, an ordinary unprivileged **Dispatch** client of the
daemon (ADR-0017). It connects to tuitord over the step-4 socket, completes the protocol
handshake, **subscribes** to its session's **Digests**, and drives whichever **AgentPort**
adapter is configured. The agent never sits in the render loop and has no private side entrance
into the daemon — it talks through the same front door as the renderer and the CLI.

- **AgentPort (port.ts)** — the seam onto the AI engine, in TUItor vocabulary: **Digests in,
  Dispatch calls out**, with branch/rewind carried as first-class tutoring moves (pi's session
  tree, ADR-0002). The rest of the app only ever talks through this interface, so the engine
  behind it can be swapped without rewriting anything. Two adapters exist from day one — the
  promise kept honest.
- **Scripted adapter (scripted.ts)** — the deterministic, token-free test driver. A script is
  fixture data: an ordered list of (expected-Digest pattern → moves to emit). On each wake it
  takes the next step, asserts the Digest matches, and returns its moves. It is a test fixture,
  not a tutor: a Digest matching no step, or one after the script is exhausted, is a loud
  `ScriptError` — never a silent skip that would let a broken flow pass CI green.
- **Agent client (client.ts)** — the socket plumbing: handshake, subscribe, the wake loop
  (receive a pushed Digest → drive the port → emit its Dispatch moves as the `agent` caller),
  and the demux of Digest pushes (`kind: "digest"`) from Dispatch responses on the one
  connection. The clock and session ride the injected context (ADR-0010); branch/rewind moves
  are observed in v0.1 (the pi adapter binds them in step 9).
- **Process entrypoint (main.ts)** — reads its config from the environment (tuitord spawns it),
  builds the configured adapter, and runs the wake loop until a signal ends the process.
- **Supervisor (supervisor.ts)** — spawns and respawns the `tuitor-agent` child by path
  (ADR-0017), so the daemon never imports the agent package and the dependency edge stays
  one-way. Respawn is warm-resume by construction: all durable state lives in the Registrar, so
  a fresh child reconnects, re-subscribes, and the session continues from Registrar state.

The pi adapter and the **ContextAssembler** sit behind this same AgentPort seam:

- **ContextAssembler (context.ts)** — session state in → the exact model message array out, owning
  every cache-discipline invariant (ADR-0011, doc 6 §6). The layout is frozen: system prompt + tool
  definitions first, then the session-stable learner-profile snapshot, then the append-only
  conversation, then **Digest** injections on the cache-safe path — never edited in place. It is
  pi-free, so the byte-identical-prefix guarantee and the loud token-budget failure are unit-tested
  with no model. Over budget throws `ContextBudgetError`, which names `compact()` — the v0.2 folding
  seam (a stub until then). Mastery changes ride appended Digest deltas, never the frozen snapshot.
- **pi adapter (pi.ts)** — the only module that imports pi. It wraps `createAgentSession` with our
  tutoring tools (pi's coding tools excluded outright), the model from env config (one model,
  ADR-0011), and pi session files under the data dir for warm-resume. Three seams meet here and
  nowhere else: the tutoring tools become pi typebox `ToolDefinition`s (each `execute` validates the
  model's arguments Zod-side, emits the **Dispatch** move, and hands the response — including a
  **Refusal** — back to the model); the ContextAssembler is bound as pi's `context` hook; pi's
  `SessionManager` writes the model-layer JSONL. pi swallows errors thrown inside its `context`
  hook, so the loud budget check lives at the wake boundary (`assertContextFits`), before each
  prompt.
- **Tutoring tools (tools.ts)** — the closed set of moves the tutor can make, each a thin shim over
  one Dispatch method, defined in our Zod vocabulary. `callTool` is the runtime checkpoint: it
  parses the model's arguments before producing any move.
- **Zod↔typebox seam (typebox.ts)** — the *only* place pi's typebox and our Zod meet. A checkpoint,
  not a cast: an unsupported Zod construct throws `SchemaConversionError` at conversion time rather
  than emitting a lossy schema; runtime validation stays Zod-side.
- **Config (config.ts)** — env-driven provider/model config (one model, ADR-0011). The API key is
  read from the environment and **never stored**; a missing key fails loud at startup, not at the
  first provider call.
- **Pedagogy prompt (prompt.ts)** — tone, flow, and the per-domain "what to draw" playbook (~3K
  tokens after the adaptive-canvas rewrite). It sits at the head of the byte-identical frozen prefix,
  so its size is paid once per cache window, not per turn (ADR-0011). The teaching rules that must
  not be lost live in **Registrar** preconditions, not here (ADR-0005), and the prompt says so.

The process entrypoint (`main.ts`) selects the adapter by `TUITOR_AGENT_ADAPTER` (`scripted` | `pi`).
The pi path runs the model loop: each pushed Digest is appended to the assembler's conversation, the
budget is asserted loud, and the model is prompted; its tool calls emit Dispatch moves through the
live connection as the `agent` caller.

## Fixtures and tests

The scripted-agent sessions are the v0.1 integration suite, run with **zero API calls**; the pi
adapter is exercised with pi's **faux provider** (a fake model returning scripted turns — no network):

- `test/context.test.ts` — the ADR-0011 byte-identical-prefix test (across turns and after a Digest
  injection) and the loud token-budget failure (exactly-at-limit passes; one-over names `compact()`).
- `test/typebox.test.ts` — Zod↔typebox round-trips for every tutoring tool (optional, nullable,
  enum, nested object, discriminated union) and the checkpoint rejecting a payload it must not pass.
- `test/config.test.ts` — missing API key fails loud at startup, naming the env var.
- `test/pi.test.ts` — the faux-driven adapter: only tutoring tools exposed, a tool call round-tripping
  a Dispatch move, the Refusal returned to the model, the ContextAssembler wired as the context hook,
  the budget pre-check, and the pi session file written.
- `test/fixtures/scr-sess.json` — a recorded Journal of the full teaching arc (teach → propose
  → attempt → ratify → schedule, plus reveal-Refusal-then-hint and a judged GradeReport),
  replayed in verification mode and asserted byte-equal envelope-for-envelope. Regenerate with
  `bun scripts/gen-scripted-fixture.ts`; CI diffs it, never hand-edits it.
- `test/fixtures/loop.json` — the full user-facing loop end to end (build-order step 10): learn →
  teach → exit ticket → resume, recorded across two Sessions and replayed in verification mode
  (`test/loop.test.ts`). It closes the lesson Session with its exit ticket, then resumes the
  (closed) Track cold and opens a recap quiz that re-mounts the just-scheduled Item offline.
  Regenerate with `bun scripts/gen-loop-fixture.ts`; CI verifies it byte-identical.
- `test/fixtures/script.json` — the script the real-process integration test feeds the agent.
- `test/integration.test.ts` — the same arc over **real OS processes** (real tuitord, real
  supervised tuitor-agent, temp dirs), including the agent-killed-mid-session → respawn →
  continue-from-Registrar-state case.

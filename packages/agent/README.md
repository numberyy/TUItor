# @tuitor/agent

`tuitor-agent` — the tutor's process, an ordinary unprivileged **Dispatch** client of the daemon
(ADR-0017). tuitord spawns one per live session. It connects to the socket, completes the protocol
handshake, **subscribes** to its session's **Digests**, and drives the configured **AgentPort**.

- **AgentPort (port.ts)** — the seam onto the AI engine: a Digest in, Dispatch moves out. Two
  adapters exist, which keeps the seam honest.
- **TutorAgent (tutor.ts)** — the real tutor: on each Digest it reads the course state
  (`trackState`), makes **one** model call with a small stable prompt and a compact state block
  (turn-prompt.ts), and sends one `tutorTurn`. A Refusal comes back as the reason for one retry. In
  an `ask` session it answers in plain text instead.
- **model.ts / config.ts / codex-auth.ts** — the model call through pi's ModelRuntime (ADR-0031):
  the provider (ChatGPT/Codex by `tuitor login`, or an Anthropic key), the model and reasoning
  effort, and the stored Codex credential in the data dir.
- **Scripted adapter (scripted.ts)** — the deterministic, token-free test driver. A script is
  fixture data: an ordered list of (Digest pattern → moves to emit). A Digest matching no step, or
  one after the script is exhausted, is a loud `ScriptError` — never a silent skip.
- **client.ts** — the socket plumbing: handshake, subscribe, and the wake loop (a pushed Digest →
  the port → its moves sent as the `agent` caller).
- **main.ts** — the process entrypoint: reads its config from the environment and runs the wake
  loop until the daemon stops it or the connection to the daemon is lost. The daemon starts the model
  adapter; a test starts the scripted one with its script (`test/scripted-agent.test.ts` in the CLI).

The scripted fixture under `test/fixtures/` (`scr-sess.json`) is produced by
`scripts/gen-scripted-fixture.ts` and verified against a fresh Dispatch in CI.

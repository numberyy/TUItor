# TUItor

An agent-driven terminal learning environment. An AI tutor teaches you by authoring live UI —
quizzes, flashcards, annotated code — and the harness renders it at native speed; your learner
memory (FSRS + SQLite) brings things back right before you'd forget them.

**Status: v0.2.** The loop teaches by *drawing* — the agent authors live UI and the harness
renders it on the real architecture (a `tuitord` daemon that owns all state; the renderer and the
agent loop as clients over one typed Dispatch seam; pedagogy enforced in the Registrar, not
prompts). Review runs offline with zero tokens. v0.2 adds:

- **Scenes with steps and gates.** The agent draws (`box`/`text`/`graph`/`table`/`chart`) and
  steps through a lesson; a *gate step* refuses to advance until the learner attempts the linked
  Item — predict-then-reveal enforced by protocol, not prompt.
- **Editor pane + `run_code`.** Read/fix/predict-output/fill-in-the-blank shapes over a QuickJS
  sandbox; predict-output exercises are graded by actual execution, never a model guess.
- **Daemon-side judge.** A supervised `tuitor-judge` grades explain-backs against a fixed rubric;
  below-confidence it defers to a learner self-grade with the judge's notes. Review never waits on
  a model.
- **Struggle-aware memory + offloading metrics.** `tuitor stats` surfaces immediate-reveal rate,
  hint-depth, and unassisted-success ratio; struggle seeds curriculum metadata (never FSRS).
- **MCP-lite.** `tuitor mcp` exposes the learner model (`get_due_reviews`, `get_learner_profile`,
  `record_outcome`) over stdio MCP — the first public protocol surface (experimental).

By design, not yet here: T3 component generation and the blessed library (v0.3), source ingestion
and the open-learner-model screen (v0.4). The user-facing README is a later (v0.5) deliverable;
this file is the orientation and the checks.

## Try it

```sh
tuitor learn "rust ownership"   # create or reopen a Track and begin a lesson
tuitor                          # resume: warm within ~4h, else a cold recap quiz
tuitor stats                    # offloading-health numbers from your own use
tuitor mcp                      # serve the learner model over stdio MCP (experimental)
tuitor ping                     # check the daemon is up
tuitor --help
```

The daemon auto-spawns on first connect; all durable state lives in SQLite under the XDG data dir
(`TUITOR_DATA_DIR` relocates it). Nothing leaves the machine except the LLM API call itself.

## Layout

- `packages/schemas` — the shared, versioned Zod contract every package imports.
- `packages/daemon` — `tuitord`: the Registrar (the one writer of learner memory and the keeper of
  the teaching rules), Dispatch, the Canvas, the Conductor (offline review), Journal + replay, and
  the warm/cold resume coordinator.
- `packages/agent` — `tuitor-agent` (the AI loop behind the AgentPort seam: a pi adapter and a
  deterministic scripted adapter) and `tuitor-judge`, the supervised fixed-rubric explain-back judge.
- `packages/renderer` — the opentui client that draws Artifacts and turns keystrokes into Dispatch
  calls.
- `packages/cli` — `tuitor`: the learn/resume command surface.

See `docs/` for the design corpus (CONTEXT.md is the vocabulary; `docs/adr/` the decisions;
`docs/roadmap/` the execution plan).

## Checks

This is an OSS-posture project from day one; CI runs all three on every push, with zero API calls
(the scripted agent and recorded fixtures carry the integration load):

```sh
bun run typecheck
bun run lint
bun test
```

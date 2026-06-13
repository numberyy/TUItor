# TUItor

An agent-driven terminal learning environment. An AI tutor teaches you by authoring live UI —
quizzes, flashcards, annotated code — and the harness renders it at native speed; your learner
memory (FSRS + SQLite) brings things back right before you'd forget them.

**Status: pre-0.1.** The irreducible loop exists — teach → record outcome → review resurfaces —
on the real architecture (a `tuitord` daemon that owns all state; the renderer and the agent loop
as clients over one typed Dispatch seam; pedagogy enforced in the Registrar, not prompts). Review
runs offline with zero tokens. By design, not yet here: an editor pane, `run_code`, a command
palette, generated UI, and source ingestion. The user-facing README is a later (v0.5) deliverable;
this file is the orientation and the checks.

## Try it

```sh
tuitor learn "rust ownership"   # create or reopen a Track and begin a lesson
tuitor                          # resume: warm within ~4h, else a cold recap quiz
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
- `packages/agent` — `tuitor-agent`: the AI loop behind the AgentPort seam (a pi adapter and a
  deterministic scripted adapter from day one).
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

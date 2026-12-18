# TUItor

**An agent-driven terminal learning environment.** An AI tutor teaches you by *authoring live UI* —
quizzes, flashcards, annotated code, walkthrough scenes — and the harness renders it at native
terminal speed. Your learner memory (FSRS scheduling on local SQLite) brings each thing back right
before you'd forget it. Everything stays on your machine except the model call itself.

> **Status: v0.5 shipped; v1.0 ("the contract") in progress.** The full loop works (teach → record →
> review resurfaces), runs on ChatGPT/Codex or an Anthropic key, and review runs **offline with zero
> tokens**. The v1.0 surface freeze is underway: the learner-model MCP surface has now graduated to
> **stable** under a published [stability & deprecation policy](docs/STABILITY.md). Versions are
> phases, not dates — see [`docs/roadmap/`](docs/roadmap/).

## Why

Most "AI tutors" are a chat box. TUItor's wedge is that the rich *teaching surface* **and** the
*memory* both live in the terminal, local-first, over **your** material:

- **It teaches by drawing, not chatting.** The agent authors interactive widgets — an MCQ you answer,
  a flashcard with an escalating hint ladder, code you fix and the harness *runs* to grade, a stepped
  walkthrough with gates that won't advance until you attempt the question. Pedagogy is enforced in
  the daemon (a *protocol*), not asked for in a prompt: reveal requires a prior attempt; nothing
  unratified ever schedules.
- **It remembers you.** [FSRS](https://github.com/open-spaced-repetition/ts-fsrs) on local SQLite
  schedules reviews; the tutor opens a returning Track knowing what you recently got wrong and what's
  predicted to decay this week — with the actual numbers, not vibes. Topics link over time (Rust
  ownership today, Rust testing next month, under one Subject).
- **It's local-first.** Learner data never leaves your machine — the only egress is the LLM API call.
  `tuitor export` (Anki / JSONL) and `tuitor forget` mean the data is yours and portable.
- **It measures whether it's making you weaker.** `tuitor stats` reports offloading-health numbers —
  immediate-reveal rate, hint depth, unassisted success — so you can see whether you're actually
  learning or just leaning on the tutor.

## Install

Requires [Bun](https://bun.sh). Clone the repo, then from its root:

```sh
./install.sh        # bun install + bun link → puts `tuitor` on your PATH
tuitor login        # sign in to ChatGPT/Codex (browser approval), or set ANTHROPIC_API_KEY
tuitor doctor       # check your terminal + tutor setup
tuitor learn "Unix file permissions"
```

A single self-contained binary is **not** offered yet — opentui's native renderer is loaded over FFI
and doesn't survive `bun build --compile`. Install from source with Bun for now.

## Quickstart

```sh
tuitor learn "<topic>"     # create/reopen a Track and start a lesson
tuitor learn ./notes.md    # teach FROM a local file (that session is then sandboxed — see Trust)
tuitor                     # home: your Subjects → Tracks (overall level + due cards), pick one to continue
tuitor resume              # jump back into your most recent Track
tuitor review              # your due cards, offline, with zero tokens
tuitor model "<topic>"     # a course's skill map: each Concept's level 0–5, due cards, misconceptions
tuitor stats               # your offloading-health numbers
tuitor export anki [track] # export scheduled cards to an Anki-importable .txt (local file, no upload)
tuitor export json [track] # back up your durable learner state to JSONL (local file, no upload)
tuitor forget <track>      # delete a Track and everything under it (dry-run preview without --yes)
tuitor doctor              # terminal + provider/auth checks, and what to fix
tuitor --help
```

## How it works

- A **`tuitord` daemon** owns all state (learner memory, the lesson canvas). The renderer and the
  agent loop are **clients** over one typed dispatch seam (a Unix socket in a 0700 dir, the node
  itself 0600 — so only your uid can reach it).
- The **agent never sits in the render loop.** It authors artifacts — preferring tier-1 prefab
  widgets, then tier-2 declarative scenes, generating fresh tier-3 components only when nothing
  reusable fits. The harness executes them; degradation always lands somewhere useful
  (T3 → T2 → T1 → markdown).
- **Code questions are graded by their tests.** For JavaScript or TypeScript the tutor can ask you
  to write or fix a small program in an editor; the app runs the question's tests on your code in
  its sandbox and grades it, with no model call.
- **Review is offline and zero-token.** A lesson question you answered on your own comes back as a
  card on a spaced schedule: the app grades a multiple-choice card and runs a code card's tests, and
  you grade a free card against its model answer. A review miss lowers that Concept's level, so the
  next lesson goes back to it.

## Trust & privacy

The honest, public version of the security posture — what is a real boundary and what is only
accident-containment — lives in [`SECURITY.md`](SECURITY.md). In short:

- **Local-first.** Learner data leaves the machine only as the LLM API call. The OAuth token is read
  from your data dir and never printed.
- **Restricted sessions run no unreviewed code.** When you teach from outside material (a file you
  point it at), that session becomes **Restricted**: it caps at reusable scenes and runs **no**
  unreviewed generated code. Restriction propagates through memory — loading a record born in a
  Restricted session Restricts the session that reads it. The posture is honest about what is a real
  boundary (only your uid can open the socket — a filesystem-permission boundary the kernel enforces,
  *not* a per-connection credential check, which Bun can't do; and fresh generated code requires
  review before it mounts) and what is only accident-containment (the static import scan).

## Project layout

A Bun + TypeScript monorepo:

| Package | What |
|---|---|
| `packages/schemas`  | Zod schemas for every tool, event, scene node, and manifest (schema-first, versioned) |
| `packages/daemon`   | `tuitord` — the Registrar (learner memory + pedagogy rules), Dispatch, FSRS, the sandbox |
| `packages/agent`    | the `tuitor-agent` loop (pi + Codex/Anthropic), the tutoring tools, the scripted adapter |
| `packages/renderer` | opentui renderables — prefabs, the scene engine, the live driver, the home/learner-model screens |
| `packages/cli`      | the `tuitor` command, the live session, the MCP server |

See [`CONTRIBUTING.md`](CONTRIBUTING.md) to build and test, and [`docs/roadmap/`](docs/roadmap/) for the
version plan. (Design notes, ADRs, and learner data stay local and are not part of the published tree.)

## Extensions

You can extend TUItor with your own Graders and scene nodes. An extension is a
directory you deliberately install (`tuitor install <dir>`) — the install act is
the trust act, exactly like `npm i`. See [`docs/extensions.md`](docs/extensions.md)
for the authoring guide and [`examples/external-extension/`](examples/external-extension/)
for a complete working example built outside the package workspace, against the published API.

## What TUItor refuses to be

- Not a chat box with a system prompt — the teaching surface is the point.
- Not a cloud service — your learner model is a file on your machine.
- Not a benchmark-maxxer — it measures whether it's making you *dependent*, and says so.

## License

[MIT](LICENSE). Learner data is always local and is never part of the source.

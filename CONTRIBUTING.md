# Contributing to TUItor

Thanks for your interest. TUItor is pre-release; the architecture is settled but the surface is still
moving, so the most useful contributions right now are bug reports from real use, and PRs that fix a
concrete issue without expanding scope.

## Setup

Requires [Bun](https://bun.sh) 1.3.14 or newer (the repo pins versions — opentui and pi are 0.x with a fast cadence).

```sh
bun install
bun link            # or ./install.sh — puts `tuitor` on your PATH
bun test            # all tests
bun run check       # types, lint and the three parts of the tests at the same time (CI runs the parts on three runners)
bun run typecheck   # tsc --noEmit
bun run lint        # biome
```

**The main tests are journeys** (`packages/cli/test/e2e`): the real program in a real terminal, with its
own daemon and tutor process. The test types keys, reads the screen and plays the ChatGPT server, so no
test reaches the internet or spends a token. A change that a learner can notice belongs in a journey. A
unit test is for what a journey cannot show at a fair cost: rules with many cases, limits of the sandbox,
and data that could be lost. The live LLM is only exercised when you run `tuitor` yourself.

## The shape of the codebase

A Bun + TypeScript monorepo (`packages/*`). A few invariants are load-bearing — a PR that bends one of
them needs to say so:

- **`tuitord` owns all state.** The screen and the tutor process reach it only as clients over one
  typed dispatch seam — all state crosses that seam. Neither the daemon nor the tutor sits in the
  render loop.
- **Pedagogy lives in protocol, not prompts.** Rules we refuse to lose (a placement question may not
  explain, levels are computed from answers and never claimed, a re-test miss lowers a level and a
  right one never raises it) are Registrar preconditions that return structured refusals — never
  thrown exceptions, never a system-prompt instruction.
- **Schema-first.** Every Dispatch call, tutor turn and live push is a versioned Zod schema; an
  unknown variant is a refusal.
- **No ambient clock or randomness in daemon logic** — it's injected through dispatch, so recorded
  sessions replay byte-identically.
- **Local-first.** Learner data leaves the machine only as the LLM API call. A feature that wants any
  other egress needs an explicit decision, or it doesn't ship.

## Per-PR checklist

1. Schemas changed? Versioned, with a changelog line.
2. New behavior? A journey shows it, and fails without it.
3. Touches the tutor's prompt? It stays small and stable: the state block changes per turn, the
   prompt does not.
4. Runs code? Only in the sandbox, and an honesty note says what is and is not a boundary.
5. Reads the clock or randomness? Through dispatch context, or it's rejected.
6. Ran a real `tuitor` session for anything user-facing, and it actually works.

## Style

Match the surrounding code: minimal and focused, no boilerplate (no unnecessary comments, type
annotations, or error handling on code you didn't change), reuse existing seams rather than adding
abstraction. Never silently swallow an error; no fallbacks unless asked for. `biome` is the formatter
and linter — run it.

## Docs

The published tree carries these contributor docs, [`SECURITY.md`](SECURITY.md) and
[`docs/STABILITY.md`](docs/STABILITY.md). The design corpus (planning notes, ADRs, the project
vocabulary) and any learner data stay local by design and are gitignored — they're not part of what
you'd send in a PR.

## Reporting bugs

Use the issue templates. For a TUI rendering bug, include the output of `tuitor doctor` (your terminal
caps + provider status — it never prints any secret) and, if you can, the steps that reproduce it.

**Security issues go privately**, not in a public issue — see [`SECURITY.md`](SECURITY.md) for the
posture and how to report.

# Contributing to TUItor

Thanks for your interest. TUItor is pre-release; the architecture is settled but the surface is still
moving, so the most useful contributions right now are bug reports from real use, and PRs that fix a
concrete issue without expanding scope.

## Setup

Requires [Bun](https://bun.sh) (the repo pins versions — opentui and pi are 0.x with a fast cadence).

```sh
bun install
bun link            # or ./install.sh — puts `tuitor` on your PATH
bun test            # property tests + golden char-frames + replay fixtures
bun run typecheck   # tsc --noEmit
bun run lint        # biome
```

The whole suite is **zero-token by construction** — a deterministic scripted agent and recorded
fixtures carry the integration load, so `bun test` never makes an API call and runs in CI on every
push. The live LLM is only exercised when you run `tuitor` yourself.

## The shape of the codebase

A Bun + TypeScript monorepo (`packages/*`). A few invariants are load-bearing — a PR that bends one of
them needs to say so:

- **`tuitord` owns all state.** The renderer and the agent loop reach it only as clients over one
  typed dispatch seam — all state crosses that seam. The daemon never sits in the render loop (render-
  dependent work like admitting a generated component runs renderer-side and submits its verdict back
  through dispatch); the agent never sits in it either.
- **Pedagogy lives in protocol, not prompts.** Rules we refuse to lose (reveal-requires-attempt, hint
  escalation, ratify-before-schedule, gate steps) are Registrar preconditions that return structured
  refusals — never thrown exceptions, never a system-prompt instruction.
- **Schema-first.** Every tool, event, scene node, and manifest is a versioned Zod schema; evolve them
  additively (new variants, never repurposed fields); an unknown variant is a refusal.
- **No ambient clock or randomness in daemon logic** — it's injected through dispatch, so recorded
  sessions replay byte-identically.
- **Local-first.** Learner data leaves the machine only as the LLM API call. A feature that wants any
  other egress needs an explicit decision, or it doesn't ship.

## Per-PR checklist

1. Schemas changed? Versioned, additive, changelog line.
2. New behavior? A test (property / golden-frame / replay fixture) covers it.
3. Touches the agent's context assembly? The frozen-prefix stays byte-identical.
4. Touches trust/taint? An honesty note is present and the provenance-propagation test passes.
5. Reads the clock or randomness? Through dispatch context, or it's rejected.
6. Ran a real `tuitor` session for anything user-facing, and it actually works.

## Style

Match the surrounding code: minimal and focused, no boilerplate (no unnecessary comments, type
annotations, or error handling on code you didn't change), reuse existing seams rather than adding
abstraction. Never silently swallow an error; no fallbacks unless asked for. `biome` is the formatter
and linter — run it.

## Docs

The published tree carries the roadmap (`docs/roadmap/`) and these contributor docs. The design
corpus (planning notes, ADRs, the project vocabulary) and any learner data stay local by design and
are gitignored — they're not part of what you'd send in a PR.

## Reporting bugs

Use the issue templates. For a TUI rendering bug, include the output of `tuitor doctor` (your terminal
caps + provider status — it never prints any secret) and, if you can, the steps that reproduce it.

**Security issues go privately**, not in a public issue — see [`SECURITY.md`](SECURITY.md) for the
posture and how to report.

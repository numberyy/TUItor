# TUItor

**A Socratic tutor in your terminal.** Name a topic and the tutor teaches it directly at your level
(no forced cold placement quiz): pure teaching turns with visuals and worked examples, constructive
checks with locked grading rubrics on a 0–5 skill map, ask-anything-anytime clarifications, spaced
re-tests, and an optional synthesis capstone. The two hardest questions of each concept answered
without help, plus every question you miss, become cards that come back for review right before
you'd forget them (FSRS scheduling on local SQLite). Everything stays on your machine except the
model call itself.

> **Status: v0.5.3, pre-release.** The Socratic loop works end to end, runs on ChatGPT/Codex or an
> Anthropic key, and review runs **offline with zero tokens**. v0.5.0 replaced the earlier
> widget-authoring tutor (scenes, generated components, extensions) with this loop; nothing is
> frozen yet — see [`docs/STABILITY.md`](docs/STABILITY.md).

## Why

- **It asks before it tells.** Each learner action gets exactly one model call and one tutor turn:
  the grade of your answer, a short explanation only when the rules allow one, and one new
  question. The rules live in the daemon, not the prompt: a placement question may not explain, and
  the tutor cannot claim a level — the daemon computes it from your answers (a level needs two right
  answers, one of them given with no help).
- **It shows you how, then you do it.** A problem can have its solution in steps: you open the first
  ones and do the rest, and each right answer leaves more of the next one to you.
- **It remembers you.** Questions you answered on your own come back as cards: the two hardest of each
  concept, and each one you missed. You see them in the lesson (re-tests) and in `tuitor review`; a
  miss lowers that concept's level, so the next lesson goes back to it.
- **It grades code by running it, and highlights code in any language.** For JavaScript or
  TypeScript the tutor can ask you to write a small program in an editor; the app runs the
  question's tests on your code in a WASM sandbox and grades it, with no model call. Opt in with
  `--allow-exec` (or `TUITOR_CODE_RUNNER=podman`) to also execute Python, C, and Rust in ephemeral
  network-free rootless Podman containers (`--pull=never`). For any language (Python, C/C++, CUDA,
  Rust, Go, SQL, Bash and more), questions can carry numbered, syntax-highlighted code snippets
  (with zero network grammar fetches) that stay on your offline review cards.
- **It shows crisp visuals everywhere.** Explanations and questions can carry memory/pipeline `blocks`,
  `graph` trees/DAGs, `plot` curves, `formula` TeX, or `drawing` SVGs. Direct kitty and Ghostty
  render full PNGs; `tmux`, SSH, and standard terminals render crisp native Unicode box-drawing and
  2×4 Braille charts instead of blurry half-block pixels. Press `Ctrl+B` anytime to toggle the right
  skill-map rail across the full-width streaming TUI.
- **It reads your files and links safely, on demand.** Point a lesson at local code (`--file`,
  `--dir`, `--diff`, or a path/URL in your topic or message) and the tutor inspects line ranges,
  searches files, fetches articles/ArXiv/YouTube captions, or recalls your cross-course knowledge
  on demand (zero SourceStore DB, max 2 read steps per turn; normal turns stay 1 model call).
  Every boundary is code-enforced: `realpathSync` canonicalization blocks symlink escapes and
  secrets (`.env`, `.npmrc`, keys), `fetch_web` opens only URLs you typed verbatim, and a
  DNS-resolved SSRF guard blocks localhost, RFC1918, Tailscale (`100.64.0.0/10`), and cloud
  metadata (`169.254.169.254`).
- **It's local-first.** Learner data never leaves your machine — the only egress is the LLM API call.
  `tuitor forget` deletes a course and everything under it.

## Install

Requires [Bun](https://bun.sh) 1.3.14 or newer.

```sh
bun add -g tuitor   # puts `tuitor` on your PATH
tuitor login        # sign in to ChatGPT/Codex (browser approval), or set ANTHROPIC_API_KEY
tuitor doctor       # check your terminal + tutor setup
tuitor learn "binary search"
```

A single self-contained binary is **not** offered yet — opentui's native renderer is loaded over FFI
and doesn't survive `bun build --compile`.

## Quickstart

```sh
tuitor learn "<topic>"     # start or continue a course (--allow-exec, --mastery, --model <id>, --effort <level>)
tuitor learn --file a.py   # ground a course in your own file(s), directory (--dir), or git diff (--diff [rev])
tuitor ask "<question>"    # a quick answer in plain text; records nothing (--model, --effort)
tuitor                     # home: your courses (level bar + due cards); pick one to continue
tuitor resume              # continue your most recent course
tuitor review              # your due cards, offline, with zero tokens
tuitor model "<topic>"     # a course's skill map: focus or drop concepts, view levels, due cards, misconceptions
tuitor profile             # inspect/edit durable learning preferences & background anchors (`pref add`, `anchor add`)
tuitor knowledge           # cross-course knowledge overview: mastered, fading, in progress, misconceptions
tuitor export [topic] --out notes.md  # export a course's skill map and Q&A cards to Markdown (offline, zero tokens)
tuitor forget "<topic>" --yes  # delete a course and everything under it (a dry run without --yes)
tuitor mcp                 # the read-only learner-model MCP server (stdio)
tuitor --help
```

In a lesson, type your answer and press Enter (a letter picks a multiple-choice option). When a
question has its solution in steps, Enter on an empty line opens the next step. Tab moves
focus out of the composer; then `p` shows your progress, `r` asks the tutor to just tell you, and `q`
quits. Page Up and Page Down scroll the lesson. Type `/focus <concept>` (or `/unfocus`) to steer
concept order, `/pref <rule>` to save a durable learning preference, `/read <path>` to explicitly
grant read-only access to a local file or directory for this session, or `? <question>` during
teaching to ask a quick side clarification without closing an open question or code editor (the
daemon counts that turn as prompted). In a code question's
editor, Tab indents, Esc (or Shift+Tab) leaves the editor, ctrl-r runs your code, and ctrl-s
submits it; a message to the tutor takes your unfinished code with it, and if you quit, it is in the
editor when you come back. The last row always names the keys that work now.

## How it works

- A **`tuitord` daemon** owns all state. The screen and the tutor process are **clients** over one
  typed dispatch seam (a Unix socket in a 0700 dir, the node itself 0600 — so only your uid can reach
  it). Every call is journaled, and a recorded session replays as a regression test.
- **The tutor never sits in the render loop.** It wakes on a learner action, reads the course state
  from the daemon, makes one model call, and sends one turn; the daemon checks the turn against the
  teaching rules and pushes the new state to the screen.
- **The record is the lesson.** Turns, re-tests and reviews are rows of one table; the phase, the
  levels and the due cards are computed from them. Quit and come back — or restart the daemon — and
  the lesson paints again from the record.

## Trust & privacy

The honest version of the security posture lives in [`SECURITY.md`](SECURITY.md). In short: learner
data leaves the machine only as the LLM API call; the OAuth token is read from your data dir and
never printed; only your uid can open the daemon socket (a filesystem-permission boundary the kernel
enforces — *not* a per-connection credential check, which Bun can't do); code runs only inside the
QuickJS WASM sandbox by default, and opt-in Python/C/Rust execution (`--allow-exec` or
`TUITOR_CODE_RUNNER=podman`) runs inside network-free rootless Podman containers with `--pull=never`.

## Project layout

A Bun + TypeScript monorepo:

| Package | What |
|---|---|
| `packages/schemas`      | Zod schemas for the Dispatch protocol, the tutor turn, learner profile, course state and live pushes |
| `packages/orchestrator` | Pure pedagogical policy (`planTurnGuidance`, Expertise-Reversal L0–L5, prerequisite repair, evidence quote verification) |
| `packages/tools`        | Shared QuickJS WASM sandbox + code-enforced on-demand world tools (`read_file`, `search_files`, `fetch_web` with DNS SSRF guard, `recall_knowledge`) |
| `packages/daemon`       | `tuitord` — the Registrar (learner memory + teaching rules), Dispatch, FSRS, the sandbox |
| `packages/picture`  | draws the picture of a question (its data, its TeX or the tutor's SVG) |
| `packages/agent`    | the `tuitor-agent` process: one model call per learner action (Codex/Anthropic), the scripted adapter |
| `packages/renderer` | opentui screens — the lesson, the code editor, review, home and the skill map |
| `packages/cli`      | the `tuitor` command, the live session, the MCP server |

See [`CONTRIBUTING.md`](CONTRIBUTING.md) to build and test. (Design notes, ADRs, and learner data stay
local and are not part of the published tree.)

## License

[MIT](LICENSE). Learner data is always local and is never part of the source.

# Changelog

All notable changes to TUItor are recorded here. The format is loosely
[Keep a Changelog](https://keepachangelog.com/); versions are phases, not dates
(see `docs/roadmap/`). This file is born with v0.2 — the first version to expose a
public protocol surface worth tracking.

Public surfaces follow a [stability & deprecation policy](docs/STABILITY.md):
once a surface is **stable**, evolution is additive (new tools/fields/variants are
appended, never repurposed) and removal requires a published deprecation cycle. The
learner-model **MCP surface is versioned** (`MCP surface vN`); every change to it lands
under a `### MCP surface vN` heading below.

## [1.0.0-dev] — The contract (in progress)

### Changed

- **The learner-model MCP surface graduates to stable.** `get_due_reviews`,
  `get_learner_profile`, `record_outcome`, and `create_review_item` are no longer marked
  experimental — they are **MCP surface v1**, frozen under the additive-evolution
  guarantee ([stability policy](docs/STABILITY.md)). Each tool description now carries its
  stability tier (`STABLE (MCP surface v1).`) instead of `EXPERIMENTAL.`. The surface still
  rides 1:1 over the daemon as the `mcp` caller — nothing bypasses the Registrar.

### Added

- **`tuitor stop`.** Stop the daemon bound to the active data dir (`TUITOR_DATA_DIR`, else the
  default store) — SIGTERM so it checkpoints the WAL and reaps its agent children, forcing only an
  unresponsive one. Idempotent (no daemon / a stale or reused pid all report cleanly, and a pid the
  OS recycled is never signalled). The daemon persists for reuse, so this is how you reclaim one left
  by a session pointed at a throwaway dir.
- **A deprecation mechanism for the frozen surfaces.** Schema-level deprecation metadata
  (`Deprecated` marker + a `StabilityTier`) lets a tool or field be retired *additively*: it
  is first marked deprecated (the marker surfaces at the tool boundary —
  `DEPRECATED (since X, removed after Y; use Z): reason`), then removed only after the stated
  cycle. No public surface is ever removed silently.
- **The installed rung — extensions.** The fourth trust rung activates: an extension you
  deliberately install (`tuitor install <dir>`) registers its Graders and scene nodes at the
  **installed** rung, mounting in Restricted sessions for the same reason blessed components do
  (the install act was your review). `tuitor extensions --list` is the install ledger. Trust
  lives in that ledger, never in a directory on disk — nothing is auto-trusted, and the agent can
  never install or self-grant a capability. The contribution manifest (`ExtensionManifest`) and
  the extension API version are frozen under the additive guarantee. See
  [`docs/extensions.md`](docs/extensions.md) and a reference extension built outside the package
  workspace, against the published API, in
  [`examples/external-extension/`](examples/external-extension/) (the v1.0 exit-criterion example).
- **A public security posture** ([`SECURITY.md`](SECURITY.md)): the honest version — what is a
  real boundary (human review before generated code runs; the socket's filesystem-permission
  boundary), what is only accident-containment (the static import scan, the PluginHost), and how
  restriction propagates through learner memory.

### MCP surface v1

- Introduced `get_due_reviews`, `get_learner_profile`, `record_outcome` (v0.2) and
  `create_review_item` (v0.4); graduated experimental → stable at v1.0.

## [0.5.0-dev] — It ships (in progress)

### Added

- **A first run that doesn't hang.** Provider auto-detect (a `tuitor login` Codex credential selects the
  Codex loop; else an Anthropic key; else an actionable error), a loud CLI pre-flight before the
  alt-screen, and **`tuitor doctor`** — terminal capabilities + provider/auth status (never the secret)
  plus the exact next step. A misconfigured tutor fails loud instead of an eternal "thinking…".
- **Own your data.** `tuitor forget <track>` deletes a Track and everything under it (a `--yes` gate and
  a dry-run preview that counts exactly what will be removed); `tuitor export json [track]` backs up the
  durable learner state as kind-tagged JSONL; `tuitor export anki [track]` writes an Anki-importable
  `.txt`. All local files, zero egress.
- **Legible agent state.** While the tutor authors the first lesson the frame shows `⋯ tutor is
  thinking… (Ns)` counting up, with the model's live reasoning streaming dim beneath it; a supervisor
  give-up surfaces an actionable error in-frame instead of a frozen wait. Reasoning traces are
  transient — never journaled, cached, or stored.
- **Packaging.** `install.sh` (bun install + link) and `tuitor --version`. The home and learner-model
  screens window a long list, keeping the selection on screen. (A single `bun --compile` binary is
  deferred — opentui's native FFI renderer doesn't survive it.)

## [0.4.0] — It knows you

### Added

- **Topics link over time.** A Subject tier groups related Tracks (Rust ownership today, Rust testing
  next month, under one "Rust"); the tutor plans against what it already taught in the Subject.
- **It remembers your misses.** Episodic recall — a returning Track opens knowing what you recently
  graded *again*/*hard*, so it revisits rather than re-teaches. Decay-aware openers cite real FSRS
  retention and days-until-it-drops, not vibes.
- **The open learner model.** `tuitor model` paints every Concept's mastery, decay forecast,
  prerequisite edges, and misconception vocabulary; select a node to start a session focused on it.
- **Teach from your material.** `tuitor learn <file>` grounds the lesson in a local file — and that
  session is tainted (capped at reusable scenes, no unreviewed generated code), with the taint
  propagating through learner memory.
- **Teach me what you just did.** An experimental MCP `create_review_item` tool turns an external
  agent's work (e.g. in your editor) into a real scheduled flashcard that surfaces in native review.

## [0.3.0] — It builds its own widgets

### Added

- **Tier-3 generation + the trust ladder.** When no prefab or scene fits, the agent generates a fresh
  component; fresh generated code is reviewed before it mounts, a tainted session runs none of it, and
  everything degrades T3 → T2 → T1 → markdown. A blessed component library lets reviewed components be
  reused, with reuse metrics; library search matches over component descriptions today — the sqlite-vec
  extension is wired with a graceful fallback when absent, but embedding-backed retrieval is deferred
  (it would be a new egress, against local-first).

## [0.2.0]

### Added

- **Learner-model MCP server (experimental).** `tuitor mcp` runs a stdio
  [MCP](https://modelcontextprotocol.io) server exposing `get_due_reviews`,
  `get_learner_profile`, and `record_outcome` — each a 1:1 proxy over the daemon
  as the `mcp` caller. Writes are ordinary review attempt Signals through the
  Registrar (nobody bypasses it); a judged GradeReport is refused at the tool
  boundary. Marked experimental in every tool description; zero-token by
  construction. The first public protocol surface.
- **Scene DSL completed.** The full plans/09 node catalog — `box`, `text`,
  `graph` (tree/DAG auto-layout), `table`, `chart` (braille line/bar) — plus
  named steps with renderer-local next/prev and **gate steps** that the Registrar
  enforces (advancing requires an attempt Signal on the linked Item, exactly like
  reveal-requires-attempt). The agent draws and steps; the harness renders.
- **Editor pane + `run_code`.** A read/annotate/edit prefab with predict-output,
  fix-this, and fill-in-the-blank shapes, over a QuickJS sandbox. Predict-output
  exercises are graded by actual execution, never a model guess.
- **Struggle-aware memory.** EventDigest derives stream-shaped struggle (idle,
  pause structure, bursts); the Registrar derives record-shaped struggle
  (wrong-streaks, hint depth, immediate-reveal rate); the Digest composes both.
  Struggle seeds new-Item curriculum metadata and never touches FSRS state.
- **`set_wake_policy`.** Per-session wake overrides (immediate / coalesce /
  suppress) layered over the static table — the hover-vs-withdraw lever.
- **Daemon-side judge.** A supervised `tuitor-judge` process grades explain-backs
  against a fixed rubric behind the Grader seam; below-confidence verdicts defer
  to a learner self-grade with the judge's notes shown. Review stays zero-token
  and never waits on a model.
- **Offloading-health metrics + cost meter.** `tuitor stats` prints the
  immediate-reveal rate, mean hint depth, and unassisted-success ratio (raw
  numbers, with a "not enough data yet" floor instead of misleading rates). A
  visible per-session token/cost meter rides the agent's measured usage.
- **Session recording (asciinema).** A renderer-side passive tee writes each
  session to an asciicast v3 cast file under the data dir's `recordings/`, keeping
  the last N (aligned with Journal rotation). Wall-clock intervals are inherent to
  the format and never enter Dispatch or replay. A config flag disables it.
- **Context folding (`compact()`).** The ContextAssembler's rewind-and-summarize
  fold: the frozen prefix and profile snapshot survive byte-identical; older
  conversation entries collapse into one mechanical summary block that preserves
  Concept/Item anchors verbatim. Deterministic and zero-token (model-written
  summaries are a later upgrade). The wake loop folds once on a budget overflow,
  then the loud `ContextBudgetError` still stands if the fold can't help.
- **Hint-stack affordance.** The hint widget is now an escalating stack: a visible
  depth meter (`hints k/N`), numbered rungs, and a "just tell me" reveal escape
  hatch (still server-gated — reveal requires a prior attempt).
- **Pedagogy eval harness (v1).** Persona-based, protocol-level evals on the
  scripted rig. A zero-token CI smoke drives a full lesson and asserts Journal
  metrics (Refusal counts, hint-depth, reveal rate, exit-ticket score) against
  ranges, and A/Bs the pedagogy prompt. `bun run eval` writes a report; the
  LLM-as-learner layer is opt-in only (loud refusal without `TUITOR_EVAL_LIVE=1`
  and a key) and never runs in CI.

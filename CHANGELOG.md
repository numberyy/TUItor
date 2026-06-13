# Changelog

All notable changes to TUItor are recorded here. The format is loosely
[Keep a Changelog](https://keepachangelog.com/); versions are phases, not dates
(see `docs/roadmap/`). This file is born with v0.2 — the first version to expose a
public protocol surface worth tracking.

## [0.2.0-dev] — unreleased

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

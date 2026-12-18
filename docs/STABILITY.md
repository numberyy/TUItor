# Stability

TUItor is pre-release (0.x). **Nothing is frozen**: every surface below may change in any
release, and each change gets a line in the [`CHANGELOG`](../CHANGELOG.md). A surface will be
frozen only when real use shows it is right.

Version 0.5.0 went back from the 1.0 work: the Socratic rework removed three surfaces that 1.0
had frozen (the Scene format, the artifact manifest and the extension manifest) and the MCP write
tools. TUItor had no outside users, so the cost was low.

## The surfaces that exist

| Surface | What it is | How it is versioned |
|---|---|---|
| The `tuitor` command | The commands in `tuitor --help` | The app version (`tuitor --version`) |
| The learner-model MCP server | `tuitor mcp`: two read-only tools, `get_due_reviews` and `get_learner_profile` | The MCP server version (2.0.0) |
| The Dispatch protocol | The daemon's socket protocol (the handshake checks its version) | `PROTOCOL_VERSION` (2) |
| The Digest | What wakes the tutor process | `DIGEST_VERSION` (2) |
| The data directory | `tuitor.db` (SQLite, with its own migrations) and `auth.json` | Schema migrations in the daemon |

A client with a different protocol version gets a clean refusal at the handshake, never a
crash. Your learner data is a local SQLite file; when a release cannot read an older file, the
daemon keeps the old file beside the new one (0.5.0 keeps it as `tuitor-2026-07.db`) and never
deletes it.

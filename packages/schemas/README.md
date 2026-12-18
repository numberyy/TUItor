# @tuitor/schemas

The shared contract. Every other package imports these versioned Zod schemas and their inferred
types; this package has no runtime dependency but Zod. An unknown variant fails parse, which
Dispatch answers with a **Refusal**.

- **dispatch.ts** — the request/response envelope every client call rides, the `PROTOCOL_VERSION`
  the handshake checks, the closed `Caller` set (`renderer`, `agent`, `mcp`), the injected
  `DispatchContext` (the only clock `nowMs`, the calling `session`, an optional `seed`), and the
  **Refusal** shape (a structured, steering "no", never an error).
- **turn.ts** — the Socratic loop: the tutor's `TutorTurn` (grade, plan, explanation, question —
  free, multiple-choice or code), the learner's `AnswerParams`, the `TrackState` every turn and
  every screen is built from, the `SkillMap`, the home screen's `TrackSummary`, and the cards
  (`DueCard`, `ReviewCardParams`, `FsrsState`).
- **digest.ts** — the **Digest** that wakes the tutor process (the learner's words), and the
  session `SessionPosture` (`teach` or `answer`).
- **transport.ts** — the wire vocabulary over the Unix socket: the `Hello` / `Welcome` /
  `HandshakeRefusal` handshake, `MAX_FRAME_BYTES`, the Digest topic the tutor process subscribes to
  (`Subscribe`, `DigestPush`), and the live-screen topic (`SubscribeLive`, `LivePush` carrying one
  `LiveOp`: `track`, `text`, `usage` or `notice`).
- **runcode.ts** — the sandbox's `RunRequest` / `RunResult`.
- **usage.ts** — a model call's measured `UsageReport` and the session's `SessionUsage`.
- **ndjson.ts** — the newline-delimited JSON framing.

# @tuitor/renderer

The screens. The renderer is a client of `tuitord`, never a holder of state: an answer is sent
through **Dispatch**, and what to show comes back as the course state.

- **Theme (theme.ts)** — the only place with colors, and the shared text helpers: bars, key hints and
  `code` in a sentence. The screens paint their own background, so a light terminal looks the same.
- **Shell (shell.ts)** — the screen frame: a header line, the transcript that reads bottom-up like a
  chat, a bounded stage for the code editor, the composer, the thinking line and the status bar,
  which names the keys that work where the focus is. From 108 columns a sidebar replaces the header.
  Split-footer screen mode, with alternate-screen one flag away.
- **Lesson (lesson.ts)** — paints a `TrackState`: the history, the open question (multiple-choice
  options as lettered lines), the verdicts and the level changes; sends the learner's answer, "just
  tell me" and code.
- **Skill map rows (skillmap.ts)** — each Concept with its Level, for the sidebar, the header, "show
  progress" and the skill map screen.
- **CodeBox (codebox.ts)** — the code question's editor (ctrl-s sends).
- **LiveDriver (livedriver.ts)** — applies the daemon's live pushes (`track`, `text`, `usage`,
  `notice`) to the Lesson and the status bar.
- **CardReview (cardreview.ts)** — `tuitor review`: one due card at a time, offline.
- **Home (dashboard.ts) and the skill map (conceptmap.ts)** — full-terminal selection screens that
  run before a Session opens, on one page frame (page.ts).
- **recording.ts** — tees a live session's terminal output into an asciinema `.cast` under the data
  dir's `recordings/`.
- **client.ts** — the `DispatchClient` seam the screens send through.

Tests are golden char-frame snapshots (opentui's `createTestRenderer` / `captureCharFrame`) plus
synthetic-keypress interaction tests — no real terminal, no PTY, no network.

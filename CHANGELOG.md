# Changelog

All notable changes to TUItor are recorded here. The format is loosely
[Keep a Changelog](https://keepachangelog.com/). This file is born with v0.2 — the
first version to expose a public protocol surface worth tracking.

## [Unreleased]

### Added

- **Hardened on-demand world tools (`@tuitor/tools`) & bounded multi-step tool loop (PR 3, ADR-0042).**
  Extracts shared QuickJS WASM `Sandbox` into `@tuitor/tools` alongside code-enforced read-only
  tools: `read_file` & `search_files` (strictly gated to paths explicitly granted via `--file`,
  `--dir`, or in-lesson `/read <path>` — never auto-scraped from prose — canonicalized with
  `realpathSync`, blocking symlink escapes, dotfiles/dotdirs, sensitive credential directories such
  as `.ssh`/`.aws`/`.kube`/`.docker`/`secrets/`, broad OS/home roots, `.gitignore`, and secret/key
  files; direct-disk line/PDF slicing capped at 4,000 chars with hard in-loop search time/count
  deadlines), `fetch_web` (strictly gated to verbatim user-typed URLs including balanced-parenthesis
  Wikipedia links + same-host redirects + DNS-resolved SSRF blocklist covering localhost, RFC1918,
  Tailscale `100.64.0.0/10`, metadata `169.254.169.254`, IPv6 local/mapped; HTML→Markdown, PDF URL
  extraction via `pdftotext` / honest fallback, binary rejection, YouTube captions + `yt-dlp` /
  honest paste fallback, dumb 24 h auto-evicted disk byte cache, zero SourceStore DB), and
  `recall_knowledge` (cross-course lookup). Normal turns remain 1 model call (ADR-0031); turns
  invoking external tools cap at max 2 parallel read steps, max 4 total model calls across retries,
  60 s total turn wall-clock cap, and Tool Result Clearing at ~11,000 chars. `--dir` now uses purely
  on-demand `search_files` & `read_file` (zero upfront prompt bloat), while `--file` and `--diff`
  preserve bounded inline `track_sources` for 1-call `sourceRef` grounding alongside on-demand
  `read_file`.
- **Full-width streaming TUI, `Ctrl+B` rail, and crisp native `tmux` Unicode visuals (PR 2).**
  Spans 100% of terminal width with a responsive 70/30 right rail (collapsible via `Ctrl+B`,
  auto-collapsing below 100 cols) and a comfortable ~100-col prose measure while visuals, code
  snippets, and the composer use full width. Streams live prose tokens and phase statuses over
  ephemeral non-journaled socket pushes (`pi-ai streamSimple` + incremental `tutor_turn` explain
  extraction, mounting structured cards only after Registrar acceptance) with a 3-zone
  cache-invariant context prefix. Inside `tmux`/SSH, `blocks`, `graph`, and `plot` diagrams render
  as crisp native Unicode box-drawing and 2×4 Braille charts instead of blurry half-block pixels.
- **Pure Pedagogical Orchestrator (`@tuitor/orchestrator`).** Pure, zero-I/O policy engine computing
  per-turn `TurnGuidance` (1-turn calibration, Expertise-Reversal L0→L5 progression, `dependsOn`
  prerequisite repair routing, visual-preference detection, and optional synthesis capstone) plus
  code-verified `verifyQuotedEvidence()` for grading accountability.
- **Persistent Learner Profile & Cross-Track Knowledge Overview (`tuitor profile`, `tuitor knowledge`, `/pref`).**
  Additive SQLite Migration 6 storing global/course learning preferences, background expertise
  anchors, concept prerequisite edges, in-place clarifications, and queued mid-flight notes.
- **Teach-first lessons, pure teaching turns, `blocks` diagrams, and ask-anything-anytime.**
  Removes the forced 3–5 MCQ placement quiz; allows pure teaching/calibration turns with
  `explainPicture` (including the new 5th `blocks` diagram kind for memory layouts, KV caches, page
  tables, and tensors); answers natural questions on open MCQs, code editors, and free checks
  (`replyAction: "clarify"` / `"pivot"`) without refusing or closing the check; queues mid-flight
  steering notes safely via `ackNotes`; locks 2–4 `question.rubric` criteria before the learner
  answers and verifies `grade.evidence.quote` in code.
- **Multi-language code snippets & local-first syntax highlighting.** Questions can carry a
  read-only `snippet` (Python/PyTorch/Triton, C/C++/CUDA, Rust, Go, SQL, Bash, JSON, JS/TS) rendered
  with aligned line numbers, `▸` highlight markers, and zero network fetches, preserved verbatim on
  re-tests and offline `tuitor review` cards. Fenced Markdown code blocks in explanations, `tuitor
  ask`, and review model answers render highlighted too.
- **Courses grounded in your own files, repos, and git diffs.** `tuitor learn` accepts `--file`
  (repeatable), `--dir` (respects `.gitignore`, skips dotfiles/secrets, prioritizes source code
  within a 24 KB default budget overridable via `--max-kb`), and `--diff [rev]` (any branch, tag,
  commit, or range). The tutor cites code via `question.sourceRef`, and the daemon validates line
  bounds and auto-slices exact ground-truth lines into reviewable snippets.
- **Learner curriculum control (`tuitor model`, `/focus`, `--focus`).** Pick a concept to focus in
  `tuitor model` (`↑↓` + `Enter`), pass `--focus <concept>` when resuming a course, or use
  `/focus <concept>` / `/unfocus` in-lesson. Drop extra concepts (`x` in `tuitor model`) while a
  course is in progress (within the 4–10 concept plan invariant).
- **Non-destructive `? <question>` side clarifications.** Ask a quick clarifying question mid-lesson
  without closing an open question or code editor; the daemon records the help on the open turn so
  the answer still counts as prompted under the mastery rules.
- **Offline Markdown export (`tuitor export [topic] [--out <file>]`).** Export any course's skill
  map, grounded sources, misconceptions, and graded Q&A cards (with fenced code snippets) using zero
  tokens.
- **Opt-in rootless Podman multi-language code runner (`--allow-exec` / `TUITOR_CODE_RUNNER=podman`).**
  Execute Python, C, and Rust code questions asynchronously off the daemon event loop inside
  ephemeral network-free rootless containers (`--pull=never`, `--network=none`, `--read-only`,
  `--cap-drop=ALL`, `--timeout=10`, `--stop-timeout=1`, forced cleanup on timeout). Runner or
  missing-image errors return a structured refusal instead of grading answers wrong, and `tuitor
  doctor` reports Podman runner status when enabled.

### Changed

- **Per-session `--model` and `--effort` overrides** on `tuitor learn` and `tuitor ask` take effect
  immediately without restarting `tuitord` (non-secret overrides only).
- **Code editor ergonomics.** `Tab` indents by 2 spaces inside the code editor (`Esc` or `Shift+Tab`
  leaves it), and an empty `ctrl-r` run tells you how to print or submit.
- **Longer explanations.** Raised the `explain` limit from 600 to 1,200 characters.

### Fixed

- **Placement test phase stays accurate** until the learner actually answers the final placement
  question, and placement multiple-choice questions refuse unmatchable prose instead of dropping it
  ungraded.
- **In-lesson re-tests now fire on free-question courses** via a grade-only handoff after the tutor
  grades a free-text answer.
- **Failing code tests show thrown runtime errors** to both the learner and the tutor.
- **`tuitor doctor`** no longer prints a double period when a server error ends in `.`.

## [0.5.3] — Lessons that teach

### Changed

- **A course goes on from your placement level.** The tutor started every concept again at level 1,
  also when the placement test showed level 3 or 4. Now it goes on at that level, and one more right
  answer confirms it.
- **Your question gets an answer.** While it teaches, the tutor may now explain when you ask
  something, on the concept of the open question. Before, it could often answer only with another
  question. The next answer then counts as prompted, so a level is still earned.
- **New material is taught, not only tested.** If you do not know a new concept, the tutor explains it
  with a small example first. A learner who is lost gets a simpler explanation and an easier question.
- **Graphs, trees and curves come as a picture,** not as a list in the text of the question.
- **The tutor sees your earlier questions** (up to 40) with their results, so it does not ask the same
  one again.
- **Fewer review cards.** A concept keeps its two hardest questions, and each one you missed. Before,
  every question you answered on your own came back: one recorded course made 47 cards, now 14. This
  also shortens the review of the courses you already have.
- **A re-test asks the hardest question that did not come back yet.** Before, it mostly asked the
  first, easy questions of the placement test again, also on concepts that the lesson had not taught
  yet.

### Fixed

- **Each weight of a graph is readable.** Where two edges crossed in the middle, one label covered the
  other. A label now moves along its edge to a free spot.
- **`tuitor review` shows the right answer after a miss** on a multiple-choice or a code card. Before,
  it said only "Not right".
- **Each answer you type in a lesson gets a grade.** The tutor could forget it: then you saw no result,
  and your next answer counted as helped. Now the app gives such a turn back to the tutor.

## [0.5.2] — A mastery course can end

### Fixed

- **`--mastery` courses can reach level 5.** Level 5 needs right answers to a level 5 question of
  form "edge" and to one of form "explain" (the learner teaches it back), but the tutor was not told.
  In a live course it asked only "edge" questions at level 5, so no concept passed level 4 and the
  final test never began. Now the tutor sees which of these forms each concept at level 4 still
  needs.

## [0.5.1] — Updated dependencies

### Changed

- **ts-fsrs 6.0.1** (was 5.4.1). Review schedules stay the same, except that no interval is now
  longer than 36,500 days (100 years).
- **MCP SDK 1.32.2** (was 1.29.0) and **zod 4.6.7** (was 4.4.3).

## [0.5.0] — The Socratic rework

The tutor no longer teaches by authoring widgets. It teaches the Socratic way: one question at a
time on a skill map of levels 0 to 5, with the teaching rules in the daemon. The version goes back
to 0.x: the frozen surfaces of the 1.0 work are gone, and nothing is frozen now
([`docs/STABILITY.md`](docs/STABILITY.md)).

### Changed

- **Install with `bun add -g tuitor`.** TUItor is one npm package that Bun runs from its TypeScript
  source; `install.sh` is gone. Each release is published from GitHub Actions with npm provenance.
- **One model call per learner action.** The tutor process wakes on an answer, a message or "just
  tell me", reads the course state from the daemon, makes one model call through pi's ModelRuntime
  and sends one `tutorTurn`: the grade of the last answer, a short explanation only when the rules
  allow one, and one new question. No idle wakes, no pi agent session.
- **Levels are computed, never claimed.** A course is a placement test, teaching, re-tests and a
  final test. The daemon computes each concept's level from the answers: a level needs two right
  answers at that level, one of them given with no help; a re-test or review miss lowers it, a right
  one never raises it. `--mastery` aims for level 5 instead of 4.
- **Answers become cards.** A question answered with no help is a card on an FSRS schedule (a miss
  comes back soon, a right answer days later). The app re-tests cards in the lesson and
  `tuitor review` runs the due cards offline with zero tokens; the review screen stays up after the
  last card until you leave it.
- **Code questions are graded by their tests.** The tutor's question carries a starter and tests;
  the daemon refuses it unless the model answer passes every test and the starter fails one. Your
  code runs in the QuickJS sandbox and is graded with no model call.
- **The live screen is one lesson.** The daemon pushes the course state (`subscribe_live`, a `track`
  op) after each turn and answer; the screen paints the skill map, the history and the open question
  from it, so a resume or a daemon restart paints the same lesson.
- **All screens have a new look.** One set of colors on a background of their own, so a light terminal
  shows them the same. In a lesson each question says its concept and what its level asks, only the
  open question is bright, and `code` in a sentence has its own color. From 108 columns the skill map
  stands beside the lesson; a smaller window shows one line of it. The status bar names the keys that
  work where the focus is, and Page Up and Page Down scroll the lesson. Home and the skill map fill
  the window; home says how many cards are due and the skill map says what each level means.
- **The next question comes faster.** The tutor uses low reasoning effort by default
  (`TUITOR_AGENT_REASONING_EFFORT` changes it), and it writes smaller programs and shorter tests for a
  code question.
- **A stopped daemon says what to do.** When the daemon stops during a lesson, the screen closes and the
  terminal tells you to run the command again. A command that fails now ends with exit code 1.
- **Code has colors.** The code editor, the tests of a code question and the code that you sent show
  keywords, values, functions, types and comments in different colors.
- **A question can have a picture.** The tutor sends the data of a curve, a tree, a list, a network or a
  state machine and the app draws it, or the tutor draws the figure itself. A re-test and
  `tuitor review` show the picture again. kitty and Ghostty show a real picture; another terminal, and
  tmux, shows it in coarse blocks with its data in words.
- **A question can have a formula.** The tutor writes it in TeX and the app sets it like a book: fractions,
  roots, sums, limits and matrices. A terminal with no real pictures shows the same formula as text.
- **A problem can have its solution in steps.** On a calculation or a trace you can open the first steps,
  one at a time, with Enter on an empty line, and do the rest. You do only the last step at first; after
  each right answer you do twice as many, after a miss half. An answer with an opened step counts as
  helped: it makes no card and cannot give a level alone. After a right answer, or "just tell me", the
  lesson shows the other steps.
- **Level 4 asks more code questions.** On a JavaScript or TypeScript topic, the tutor more often gives
  a program with a bug to find and fix, and the app's tests grade it.
- **Every command starts faster.** The AI library, the screen and the MCP library load only in the
  commands that use them.
- **A course with pictures opens faster** and needs less memory: a picture is drawn when its question
  comes on the screen. In kitty and Ghostty a scroll sends about 40 times fewer bytes.
- **The daemon stores less.** The journal kept two more copies of the course state for each turn. It
  now keeps only the calls that can change the record, refused ones too: no reads. A call for a course
  that was forgotten in another window leaves no row with its name.
- **`tuitor forget` takes the name that the screens show**, and `learn`, `model` and `forget` take a name
  of more than one word with no quotes. `forget` and `model` list your courses when no name matches.
- **A command that cannot do its work ends with exit code 1**, also `doctor`, `model`, `review` and `ping`.
- **The Digest is the learner's words** (Digest version 2), and the Dispatch protocol is version 3: an
  answer names the question it is for. A daemon of another version now gets one clear line.
- **A database from before this version is archived on start.** `tuitord` renames it to
  `tuitor-2026-07.db` beside the new one and starts fresh; if that file already exists it stops and
  says so, and never overwrites it.
- **The MCP server is two read tools:** `get_due_reviews` and `get_learner_profile`, on the new
  skill map (each subskill's level, and the provisional level a placement answer gave until a
  second check confirms it).
- **pi 0.79.1 → 1.10.0, and new default models.** The tutor loop runs on
  `@earendil-works/pi-coding-agent` / `pi-ai` 1.10.0 (pinned; `bun.lock` updated). The default
  Codex model is now `gpt-6.2-sol` (a ChatGPT account refuses the old `gpt-5.5`), and the default
  Anthropic model is `claude-sonnet-5-5` (pi 1.10 no longer lists `claude-sonnet-4-5`).
  `tuitor doctor` now prints the model and its reasoning effort and sends it one tiny request
  (model check): a model the account may not use, or one pi's catalog does not list, is no longer
  "good to go". pi now reads its config only from the data dir and in-memory settings (never
  `~/.pi/agent`), and its idle cache warming is off, so every model call is one the tutor loop
  made. The stored `auth.json` format is unchanged.
- **opentui 0.4.1 → 0.9.19** (pinned; `bun.lock` updated), which needs Bun 1.3.14 or newer. The editor and the skill map take exactly
  the rows they need from the first frame, and a scrollbar shows only when there is more to see. A
  screen is now finished when the terminal is restored, so the next screen or the shell prompt never
  starts before that.

### Fixed

- **A click on the lesson no longer makes letters into commands.** After a click, `r` gave up the open
  question and `q` quit.
- **An option typed as text is an answer, also when it ends with `)` or `.`** The app did not take
  `O(log n)`.
- **Code in the sandbox.** A very large result stopped the lesson and lost the code. Some endless loops
  stopped the daemon for 10 s: the limit is now 5 s and the lesson says that the code ran too long. The
  memory limit did not work and is now 128 MB. `console.log` shows `NaN`, `undefined` and `10n`, and code
  in a promise runs. Endless recursion no longer breaks the runs after it.
- **Reviews no longer push the open question off the lesson**, or the last answer out of the tutor's sight.
- **`tuitor forget` removes your words from the database file too**, not only from the course.
- **An answer cannot land on a question that you did not see**, when a course is open in two windows.
- **A missing or changed key says so at once.** A key that was set after the daemon started gave a wait
  of 30 s and no reason. The lesson now says why, and to run `tuitor stop`.
- **The answer line takes 10,000 characters**, says when it is full, and keeps the words of a paste apart.
  It cut an answer at 1,000 characters and said nothing.
- **`tuitor mcp` works again after the daemon stopped.**
- **A daemon that cannot start says why at once**, not after 5 s.
- **The tenth picture of a lesson no longer prints a warning over it**, and a very large graph shows.
- **`tuitor doctor` ends after 60 s** when the model does not reply.
- **A partly right answer brings its card back in minutes.** The schedule took it as a right answer, so
  the card came back later each time, after a month or more. The lesson already counted it as a miss.
- **A message during a code question keeps your unfinished code.** The editor closes with the question,
  and the code in it was lost. Now it goes with the message (or with "just tell me"): the lesson shows
  it, the record keeps it, and the tutor reads it and can put it back in the editor with its next
  question. It is not graded.
- **Quitting during a code question keeps your code.** The editor opens with it when you continue the
  course. Closing the terminal window keeps it too. If it cannot be kept, the terminal says why.
- **Backspace in the code editor keeps the line.** Emptying the last line of the starter code also
  deleted its line break.
- **A lesson and a review follow the size of the terminal window.** They kept the size they started
  with. The recording notes each new size.
- **Closing the terminal window ends `tuitor`.** The process stayed alive with no terminal.
- **A rejected ChatGPT sign-in says to run `tuitor login`.** The server can reject a token before its
  stored expiry. A lesson and `tuitor ask` then said only to try again, and `tuitor doctor` said to
  change the model. After the login, the next message continues the same lesson.
- **A daemon that does not start says why.** The CLI used to spawn `tuitord` with its output
  thrown away, so every start failure read "tuitord did not become ready". The daemon's stderr now
  goes to `run/tuitord.log` in the data dir, and the CLI shows it when the daemon does not start.
- **Keys typed as soon as the lesson shows are not lost.** The screen painted a message from the tutor
  before the answer line had the focus, so a quick answer went nowhere.
- **`learn` and `ask` with no terminal say so and stop.** Before, they made the course and then wrote the
  screen into the pipe and waited for ever.
- **A second window on a course shows each new question at once.** The daemon pushes the course state
  to every window on the course, not only to the one that answered.
- **A quick question is not lost when its tutor stops.** The restarted tutor answers it.
- **`tuitor ask` does not go into an open course.** Each `ask` has a course of its own, so a question on
  the same topic as a course gets a quick answer, not the course. The daemon forgets that course when
  the screen closes, also when the terminal was killed, and at its next start after a crash.
- **A wrong API key says to change the key.** `doctor` and the lesson used to say to change the model.
- **The tutor stops at once when the daemon dies,** also while it waits for the model.
- **A database that cannot be opened names its file** and says what to check.
- **`console.log` in your code prints values much as Node does.** Before, `NaN` and `undefined` in an
  array printed as `null`, and a `Map` or a `Set` printed as `{}`.

### Removed

- The canvas tier: prefabs, scenes and gate steps, generated components, the component library and
  blessing, animations, graphics, extensions (`tuitor install`, `tuitor extensions`), and the trust
  and taint system (`tuitor trust`, Restricted sessions).
- The older learning model: Items and Signals, the Syllabus, Subjects, Episodes, the Conductor, exit
  tickets, warm and cold resume (resume now opens the course again from its record), the Anthropic
  judge and the deprecation machinery.
- `tuitor learn <file>` (teaching from a local file), `tuitor stats`, `tuitor export`,
  `tuitor login --from-codex`, and the MCP write tools (`record_outcome`, `create_review_item`,
  `create_lesson_handoff`).
- Split-footer screen mode (`TUITOR_SCREEN_MODE`), which showed only one row of the app. TUItor always
  takes the full window, and `tuitor doctor` no longer prints a screen mode.
- The variable `TUITOR_RESUME_TRACK`: home and `tuitor model "<topic>"` open a course.
- The screen recordings (`recordings/*.cast` in the data dir). Nothing read them, and `tuitor forget`
  did not remove them. You can delete the folder.
- The persona eval harness (`bun run eval`) and `docs/roadmap/` (both measured or planned the
  widget tutor; git history keeps them).

## [1.0.0-dev] — The contract (never released; replaced by 0.5.0)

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
- **The flagship handoff — "teach me what you just did."** A new MCP tool,
  `create_lesson_handoff` (**experimental**, MCP surface v2 below): a coding agent that just
  finished a change hands TUItor `{title, summary, items: [{front, back, concept?}…], source?}`
  and gets back a review-ready lesson seed — one Track (created-or-reopened by clean title, so
  re-handoffs never fork near-duplicates) holding a handful of scheduled flashcard Items, each
  authored through the same propose → ratify → schedule path the tutor uses. The learner's next
  `tuitor` visit shows the Track on the dashboard naturally. Foreign-agent text is the restriction
  carrier: the handoff session is restricted before anything is authored, so every minted Concept
  and Item is born untrusted and re-restricts whoever loads it later.
- **Component search that actually finds reuse.** Library search is now SQLite FTS5 over the
  manifest's own text — name, description, declared event names, and the authoring prompt — porter-
  stemmed, prefix-matched, bm25-ranked, so "pendulum swing animation" finds `pendulum-swing-ascii`
  (live dogfooding: the old description-substring match missed it, so reuse-before-generate rarely
  fired and the library never compounded). Purely local, still **no embedding egress** — the vec0
  table stays empty until the embedding ADR ([ADR-0029](docs/adr/0029-fts5-library-search-before-embeddings.md));
  a SQLite build without FTS5 degrades to the substring path, never crashes.
- **Refusals that steer, measured against a live agent.** The already-exists `generateComponent`
  Refusal now names every stored version of the name and the next free one, and leads with the
  cheaper move — mount the stored component by name@version (a live agent blindly probed
  1.0.1→1.0.4, one burned model turn per guess). The encode-before-test Refusal names exactly which
  artifacts count as encoding (a sync test pins the list to dispatch's set) and its literal
  `coupledPretest: true` escape hatch. Malformed `propose` params get a one-line human steer naming
  the usual cause before the Zod path dump.
- **Track-title hygiene + near-duplicate steering.** A Track is titled by a mechanical clean title
  ("ANIMATE A SPINNING BEYBLADE, T3 STYLE" → "Spinning beyblade") — stored on create, and applied at
  display time so legacy raw-prompt rows read clean without a migration. A new topic that
  near-matches an existing Track (same normalized words, or a word-boundary refinement) resumes it
  instead of minting a duplicate, saying so in the opening frame — never silently; the dashboard
  marks remaining near-duplicates with `≈`. And `tuitor ask` cleans up after itself: a quick answer
  that stayed a quick answer deletes its freshly-minted, memory-empty Track and prints the exact
  `tuitor learn "<topic>"` to convert it into a real lesson. (Live dogfooding: 18 Tracks titled by
  raw shouted prompts, 7 of them beyblade variants.)
- **Real-sized sources.** `tuitor learn <file>` over the 50 KB inline cap no longer hard-cuts at the
  boundary: text is mechanically chunked (headings, then paragraphs) and compacted into a bounded
  extract — a structural outline plus the most content-dense chunks, every elision named inline. No
  model calls, no embeddings; it reads at most 4 MB (~80× the old effective ceiling) and says so
  honestly past that; binary over-cap files keep the plain honest truncation.
- **Prompt-cache health in `tuitor doctor`.** `UsageReport` gains optional
  `cacheReadTokens`/`cacheWriteTokens` (a pure additive append — `inputTokens` keeps meaning uncached
  input), and doctor grows a CACHE section that folds the last session's journaled usage into a
  measured hit ratio, WARNs when the cache never hit across turns (the frozen-prefix promise being
  broken re-bills the full prefix every turn), and says "provider reports no cache telemetry" instead
  of faking a number.

### Fixed

- **Generated components actually render — the loader.** The `data:`-URL dynamic import could not
  resolve the bare `@opentui/core` specifier every correct component imports, so **every** real
  generated component crashed to the Floor on mount (the "7 versions of beyblade-spin-visual" rage
  loop in the live db). The live session's component loader now writes the module to a unique temp
  file under the CLI package — where the workspace dep resolves — imports the file URL, and removes
  it after load. Same accident-containment posture, only import resolution changed. Live-verified.
- **Generated components actually animate — the live-loop request.** opentui drives frame callbacks
  only while the render loop runs, and the loop runs only under a `requestLive()` request — which
  nothing in the codebase ever held, so every animated component froze at frame 0. The PluginHost now
  holds a live-loop request for the lifetime of any component that registers `onFrame`, released on
  crash/destroy; test renderers pause the loop so golden frames stay deterministic. Live-verified:
  the pendulum visibly swings.
- **Mount by name@version.** `generateComponent` returns `{id, name, version, rung}` — never the
  source — so the real agent flow mounts a generated component by name alone; that mount used to fail
  the renderer's source requirement and fall to the Floor. The mount route now resolves the STORED
  source+manifest from the library BEFORE the trust decision (a name with nothing stored is Refused
  with an honest "generate it first"). Three trust-facing consequences, each deliberate: the
  Restricted review-to-unlock pane now shows the real stored source for a name-only mount (it used to
  receive an empty string, so the unlock could never complete); a blessed component's substitution
  carries the stored manifest alongside the reviewed source (source alone floored at the renderer);
  and a **Trusted session mounting a stored component whose birth session was Restricted is now
  Refused pending the same user review** — tainted origin propagates to the mount (ADR-0020), so a
  poisoned ingest's component can never ride into a later clean session under an innocent
  name@version. Mount artifacts also gained an optional `props` field (additive): the same stored
  component re-mounts with new data as its frozen `host.props`, which is what makes library reuse
  real.
- **Empty states stop flashing and dead-ending.** `tuitor review` pre-flights the due queue before
  any renderer exists, so an empty queue prints one line instead of booting and tearing down the full
  alternate screen (and the doubled "…is empty (empty)." wart is gone — one shared wording). A bare
  `tuitor model` whose most-recent Track has no Concepts now names the Tracks that DO hold a mapped
  Concept instead of dead-ending on "Nothing mapped". Sparse `tuitor stats` prints one honest block —
  what is recorded, what unlocks the rates — instead of the same apology per metric.
- **Version string.** `package.json` said `0.5.0-dev` while this changelog was already at 1.0.0-dev;
  it now says `1.0.0-dev`.

### MCP surface v2

- **Added `create_lesson_handoff` (experimental).** New tools start experimental
  ([stability policy](docs/STABILITY.md)): it may change or vanish without a deprecation cycle
  until it graduates on usage evidence, and its description says so at the tool boundary
  (`EXPERIMENTAL (MCP surface v2; may change without a deprecation cycle).`). Takes
  `{title, summary, items: [{front, back, concept?}…] (max 20), source?}`; returns
  `{track, title, itemsCreated, itemsExisting}`; idempotent per card (re-sends skip and are
  counted in `itemsExisting`). The four v1 tools are untouched — this is a pure append under the
  additive-evolution guarantee.

### MCP surface v1

- Introduced `get_due_reviews`, `get_learner_profile`, `record_outcome` (v0.2) and
  `create_review_item` (v0.4); graduated experimental → stable at v1.0.

## [0.5.0-dev] — It ships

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

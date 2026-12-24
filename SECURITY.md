# Security posture

This is the honest version, in public. It says what TUItor actually defends, what
is a real boundary, and — just as plainly — what is *not* one. If a sentence here
oversells, that is itself a bug; report it.

TUItor runs entirely on your machine. The only thing that ever leaves it is the
LLM API call (and only when you run a live tutoring session — review is offline).
So the threat model is not "a server gets breached." It is narrower, and it drives
everything below.

## The threat model

The tutor reads your words and its own course record, and it writes questions. Two
things it writes can run on your machine: the **tests** and the **model answer** of
a code question, which the app runs to check that the question is fair. Your own
answer to a code question runs too. All of that is code, and some of it comes from a
model — so it runs **only inside the sandbox** below, never as part of TUItor itself.

## Real boundaries (the kernel or the WASM engine enforces these)

- **The daemon socket is a filesystem-permission boundary.** `tuitord` owns all
  state; clients reach it over a Unix socket that lives in a `0700` directory you
  own, and the socket node itself is `chmod 0600`. Only your uid can reach it.
  Being honest about *how*: Bun exposes no `SO_PEERCRED` on Unix sockets, so
  TUItor **cannot** read the connecting peer's uid in-process. It does **not** do a
  per-connection peer-credential check. The boundary is the filesystem permissions
  alone — which is a real, kernel-enforced boundary, just not the one you might
  assume from the phrase "peer check."
- **Code runs in a QuickJS WASM sandbox by default.** Tests, model answers and your code
  for JavaScript and TypeScript run in QuickJS compiled to WASM, on a Worker thread. The
  guest has no ambient host access — no `require`, `process`, `fetch` or file system — and
  the daemon never hands it a host object. The escape-attempt tests check this.
- **Opt-in multi-language execution runs in a rootless Podman container.** When you
  explicitly opt in with `--allow-exec` or `TUITOR_CODE_RUNNER=podman`, Python, C and Rust
  code questions run asynchronously off the daemon event loop inside an ephemeral rootless
  container with `--pull=never` (no network image pulls), `--network=none`, `--read-only`,
  a `64m` `nosuid` `/tmp`, `--memory=256m`, `--cpus=1`, `--pids-limit=64`, `--cap-drop=ALL`,
  `--security-opt=no-new-privileges`, `--timeout=10`, `--stop-timeout=1`, and forced container
  cleanup on timeout. Being honest about this boundary: unlike QuickJS WASM, container
  isolation depends on your host kernel and rootless Podman setup — which is why it is
  strictly opt-in and disabled by default.
- **A picture is drawn in WASM too.** The tutor can send its own SVG for a question. The library that
  draws it (resvg) is compiled to WASM with no file or network access, and the app takes only plain
  shapes and text: no images, links, styles or scripts.
  A formula is the exception: MathJax, a JavaScript library in the app's own process, reads the tutor's
  TeX as data. It has only the math commands: none can define a command, load a file or make a link.

## NOT a security boundary (do not rely on these as one)

- **The sandbox's limits are hygiene.** The cycle budget, the memory cap and the
  output cap keep a runaway program from wedging the daemon. They are not an extra
  wall around the sandbox.
- **A code grade is not tamper-proof.** The tests run in the same sandbox as your
  code, and the app captures the built-ins the tests use before your code runs, so
  an honest mistake cannot fake a pass. Code written on purpose to fool its own
  grade only cheats you; it gets no access to anything.

## Failures stay loud and local

A refusal (a teaching rule that says no) is a structured, explained response,
never a thrown exception across the seam. A tutor that keeps crashing is stopped,
and the lesson screen says so and names `tuitor doctor`.

## Local-first

Learner data never leaves your machine except as the LLM API call itself. The
provider OAuth token is read from your data directory and is never printed (not by
`tuitor doctor`, not in logs). `tuitor forget` deletes a course and everything
under it — all local, zero egress.

## Reporting a vulnerability

Please report security issues **privately**, with GitHub's private vulnerability
reporting (the repository's **Security** tab → **Report a vulnerability**), rather
than opening a public issue, so a fix can land before details are public. Include what you found, how to reproduce it, and
which boundary above it crosses. Because TUItor is local-first and pre-release,
there is no bug-bounty program; honest reports are genuinely appreciated.

A report that shows one of the **NOT a boundary** items failing (a runaway program
slipped past a limit, a code grade was fooled) is a quality bug, valuable but
expected. A report that shows a **real boundary** failing — sandboxed code reaching
the host, a non-uid process reaching the socket — is the serious kind.

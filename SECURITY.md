# Security posture

This is the honest version, in public. It says what TUItor actually defends, what
is a real boundary, and — just as plainly — what is *not* one. If a sentence here
oversells, that is itself a bug; report it.

TUItor runs entirely on your machine. The only thing that ever leaves it is the
LLM API call (and only when you run a live tutoring session — review is offline).
So the threat model is not "a server gets breached." It is narrower and stranger,
and it drives everything below.

## The threat model

TUItor's AI tutor **authors code** — it writes small UI components (Tier 3) that
the harness runs on your machine to teach you. That is the whole product. It also
**reads material you point it at** — a file, a repo, a summary handed over by
another agent. Untrusted text it reads can contain hidden instructions ("prompt
injection") aimed at making it author *malicious* code that then runs locally.

That is the opposite of the threat model most agent tools have. A coding agent
(Claude Code, Codex) trusts your prompt and gates the *agent's actions* on your
machine; those tools' own docs call that approval flow "not a security boundary,"
just awareness. TUItor's danger is upstream of actions: it is **generated code
born from untrusted input**. So our one real boundary is **human review before
generated code runs**, and we build the rest of the posture to keep that boundary
load-bearing.

## The one rule

> **A session built from untrusted material runs no unreviewed code.**

Everything else is the machinery that makes that rule true and keeps it honest.

## Trusted vs Restricted sessions

A session is **Trusted** or **Restricted**.

- A session is **Restricted the moment it reads any untrusted source** — a pasted
  blob, an ingested file, a foreign agent's text over MCP, or a memory record born
  in a Restricted session. There is **no exemption for your own files**, and none
  for TUItor's own source code: a hidden instruction does not care whose file it
  is in, so neither do we.
- A Restricted session is **capped at Tier 2 (Scenes)**: declarative data drawn by
  our own trusted code. The worst a poisoned input can then do is draw a weird
  diagram — it cannot get fresh generated code onto your machine without you.
- If the tutor wants to mount fresh Tier-3 generated code in a Restricted session,
  **you review the source first — every component, every time.** Approving one says
  nothing about the next: the same poisoned context shaped both, so there is no
  memoization. (Blessed and installed components are the reviewed-once exception —
  see the rungs below.)
- Restriction is **sticky** for the session: the model has already read the
  material; removing it does not unread it.
- Lifting restriction is always a **deliberate human act**, never a default. You
  vouch for a source with `tuitor learn --trust <file>`, or "Trust this source" at
  entry, or "Approve & always trust" at the review pane. **A malicious file can
  never mark itself trusted — only you can.** Persisted trust is per source path
  (manage it with `tuitor trust --list` / `--forget`); a vouched-for source opens
  Trusted next time, everything else opens Restricted.

When a session is Restricted, TUItor says so in plain English in-frame — "this
lesson is built from an outside source, so any custom widget the tutor writes will
pause for your review first" — rather than silently changing what it can do.

## Restriction propagates through memory — text carries, numbers are clean

This is the subtle part, and the one most worth getting right.

Every learner-memory record that carries **model-authored or source-derived text**
— an Item's question, its hints, an Episode summary, a misconception tag — also
carries the trust state of the session that created it. Loading a
Restricted-origin record back into a later session (review, episodic recall,
cold-resume) **Restricts that session too**, exactly as re-reading the original
material would.

**Numbers do not carry.** Grades, FSRS scheduling state, timestamps — these are
not a prompt-injection carrier, so they never restrict anything. This is why
recording a self-grade over MCP (`record_outcome`, which writes only a grade and a
boolean) does *not* restrict, but authoring a flashcard over MCP
(`create_review_item`, which writes a foreign agent's *text*) **does**.

The honest consequence we accepted: a Track built on ingested material is
effectively Restricted-for-life — its Items re-restrict every future session that
reviews them. That is the designed degradation (Scenes + reviewed components +
review-to-unlock), not a regression. Without it, a poisoned PDF could plant an
instruction inside a flashcard and have it surface weeks later in a session that
believes it is Trusted — breaking the one rule through the back door of our own
memory.

## The trust ladder — four rungs

Generated components live on a four-rung ladder. The rung decides whether a
component may mount in a Restricted session without a fresh review:

| Rung | What it is | Mounts in a Restricted session? |
|---|---|---|
| **quarantined** | fresh Tier-3 code the tutor just wrote | No — review it first, every time |
| **approved** | reviewed for *this* session | No re-review *this* session; re-quarantined next |
| **blessed** | you reviewed it and promoted it into your library | **Yes** — bless-time review is the load-bearing review |
| **installed** | code from an extension *you deliberately installed* | **Yes** — the install act was your review |

**blessed** and **installed** mount in Restricted sessions for the same reason: the
code has not changed since a human vouched for it, and the only thing the AI
supplies at mount time is *props* — data, checked against the component's declared
schema, the same exposure a Scene already has. Re-reviewing unchanged code on
every mount would just train you to skim, and would make the library useless in
exactly the sessions (your PDFs, your repos) where reuse matters most.

### "installed" is a human trust act

The fourth rung, extensions, is active as of v1.0. An installed extension runs
**code you deliberately installed** — and *that install act is the review*, exactly
like blessing a component or running `npm install` on a package you chose.

- An extension's capabilities are placed at the **installed** rung **only** through
  the deliberate `tuitor install <dir>` flow, which shows you the manifest and asks
  for an explicit yes. That yes is you vouching for the code.
- The loader **never** auto-trusts extension code. Finding an extension directory on
  disk does nothing; trust lives in the install ledger, never in the filesystem. On
  startup TUItor re-registers only extensions you *already* approved — it never
  promotes something it merely found.
- The agent can never install an extension or self-grant a capability: the install
  route is human-driven (renderer-only), the same gate that guards blessing.

## What is a real boundary, and what is not

**Real boundaries (the kernel enforces these):**

- **The daemon socket is a filesystem-permission boundary.** `tuitord` owns all
  state; clients reach it over a Unix socket that lives in a `0700` directory you
  own, and the socket node itself is `chmod 0600`. Only your uid can reach it.
  Being honest about *how*: Bun (1.3) exposes no `SO_PEERCRED` on Unix sockets, so
  TUItor **cannot** read the connecting peer's uid in-process. It does **not** do a
  per-connection peer-credential check. The boundary is the filesystem permissions
  alone — which is a real, kernel-enforced boundary, just not the one you might
  assume from the phrase "peer check." (Note: the socket authenticates the local
  *process*; it says nothing about the *provenance of the text* that process
  forwards. That is what the Restricted-session model above is for.)
- **Human review before generated code runs.** Fresh Tier-3 code cannot mount in a
  Restricted session without your review, every time.

**NOT a security boundary (do not rely on these as one):**

- **Static import scanning is accident-prevention, not a security boundary.** When
  loading a generated or extension module, TUItor scans for alarming imports
  (`node:fs`, `child_process`, `net`, …) and refuses them with a "this is hygiene,
  not security" message. This catches *mistakes*. It does **not** stop a determined
  attacker — import scanning is trivially evadable, and we will never claim
  otherwise. The boundary is the human review; the scan is a courtesy on top of it.
- **The PluginHost is accident-containment, not a sandbox.** It isolates a
  component's failures for attribution and clean degradation, not adversarial
  isolation.

## Degradation always lands

A component that fails to load, parse, or render never crashes the session — it
degrades down the ladder (Tier 3 → Tier 2 → Tier 1 prefab → markdown) to something
useful. A refusal (a pedagogy or trust precondition that says no) is a structured,
explained response, never a thrown exception across the seam.

## Local-first

Learner data never leaves your machine except as the LLM API call itself. The
provider OAuth token is read from your data directory and is never printed (not by
`tuitor doctor`, not in logs). `tuitor export` (Anki / JSONL) and `tuitor forget`
mean the data is yours, portable, and deletable — all local files, zero egress.

## Reporting a vulnerability

Please report security issues **privately** — email nikhilbery@gmail.com with
"TUItor security" in the subject — rather than opening a public issue, so a fix can
land before details are public. Include what you found, how to reproduce it, and
which boundary above it crosses. Because TUItor is local-first and pre-release,
there is no bug-bounty program; honest reports are genuinely appreciated.

A report that shows one of the **NOT a boundary** items failing (the scan missed
an accident, the PluginHost leaked an error) is a quality bug, valuable but
expected. A report that shows a **real boundary** failing — generated code mounting
in a Restricted session without review, a memory record losing its restriction, a
non-uid process reaching the socket — is the serious kind.

# Cross-cutting: standing mandates, engineering practice, watch items

Rules that apply to every phase. A phase file never repeats these; a PR checklist can.

## Standing mandates (from the design corpus — violations need discussion)

- **Pedagogy-in-protocol** (ADR-0005): rules we refuse to lose live in Registrar
  preconditions, never prompts. New teaching rules ask "tool precondition or prompt?"
  with precondition as the default.
- **Cache discipline** (ADR-0011): frozen tool list first; append-only context; one
  model in the main loop (side work via subagents/judge); Digest injection never busts
  the prefix; byte-identical-prefix test stays green. Tactics current as of research:
  request-level auto `cache_control`, `max_tokens: 0` pre-warm across think-time,
  per-model minimum prefix sizes.
- **Schema-first, additive evolution**: every tool, event, Signal, scene node, manifest
  is versioned Zod; new variants, never repurposed fields; unknown = refusal.
- **No ambient clock or randomness** in harness logic — injected through Dispatch
  (ADR-0010); violations are replay bugs by definition.
- **Replay fixtures with every feature**: a feature isn't done until a recorded session
  exercises it in verification replay. There is deliberately no separate hand-written
  integration suite.
- **Honesty notes are content, not disclaimers**: anything that looks like a security
  boundary but is accident-containment (import scanning, rung capabilities, PluginHost
  attribution) says so wherever it's documented (ADR-0006 et al.).
- **Interleaving** is the default ordering for review queues and drills; planners
  inherit it.
- **Degradation lands somewhere useful** (T3→T2→T1→markdown), every phase, including
  offline.
- **Local-first**: learner data leaves the machine only as the LLM API call. New
  features that want egress get an ADR or don't ship.
- **Item quality discipline** (D-5): narrative anchoring, scenario over surface recall,
  ratify-before-schedule, persona-simulation for difficulty when it lands.

## Engineering practice (OSS posture from day one)

- **CI on every push**: typecheck, lint, `bun test` (property tests + golden frames +
  replay fixtures), zero-token by construction (scripted agent, fixtures).
- **Pinned dependencies + a per-phase upgrade ritual**: opentui and pi are 0.x with
  hot cadence (research refresh: opentui ~10 releases/3.5 weeks; pi every 1–3 days).
  Once per phase, deliberately: read upstream changelogs, bump, run the full replay
  suite, record breakage notes in scratchpad. Never bump mid-feature.
- **The startup assertions**: `select vec_version()` after loading sqlite-vec (silent
  ABI failure mode); protocol-version handshake on every client connect.
- **Conventional, boring releases**: tags per phase completion; CHANGELOG maintained
  from v0.2 (first public surface) onward.
- **Docs discipline holds in public**: CONTEXT.md vocabulary in all public docs; ADRs
  for hard-to-reverse decisions; the roadmap updated when reality disagrees with it —
  the file is the plan, not a press release.

## Watch items (standing, owner-checked at each phase boundary)

| Watch | Why | Trigger |
|---|---|---|
| opentui split-footer/scrollback maturity | v0.1 transcript bet on weeks-old API | breakage → alternate-screen fallback flag |
| opentui issue #92 (images) | unblocks raster charts/thumbnails | lands → post-1.0 image item activates |
| pi/Earendil Fair Source edges (RFC 0015) | core MIT committed; add-ons may not be | any add-on dependency → license check first |
| OpenClaw's vendored loop | our documented exit path from pi | pi churn pain → re-read their lessons |
| DeepTutor TUI signals | wedge halves if they ship one | TUI roadmap item appears → sharpen wedge memo |
| Anti-Agent (antiagent.io) | closest conceptual neighbor (web) | feature overlap grows → positioning pass |
| Eedi/LearnLM trial 18079 (~Jan 2027) | direct test of the longitudinal-memory bet | results → positioning + maybe pedagogy updates |
| Anki bridge ecosystem (ankimcp et al.) | ride, don't build | v0.4 start → pick the healthiest bridge |
| quickjs-emscripten bus factor | one-maintainer dep at a real boundary | staleness → quickjs-ng variants ready |

## The per-PR checklist (distilled)

1. Schemas changed? Versioned, additive, changelog line.
2. New behavior? Replay fixture recorded; property tests still pass.
3. Touches context assembly? Prefix test still byte-identical.
4. Touches trust/taint? Honesty note present; provenance propagation test passes.
5. Reads clock/random? Through Dispatch context or rejected.
6. New term of art? CONTEXT.md first, then code.

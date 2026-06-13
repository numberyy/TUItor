# TUItor roadmap

The execution plan: what ships in each version, in what order, and what gates it.
Design truth lives in `docs/plans/` and `docs/adr/` (local design docs); this folder is
written to stand alone — each phase file restates the decisions it depends on in plain
English, with ADR/plan numbers as pointers for the owner. Where this folder conflicts
with `docs/plans/02` (the original Python-era roadmap) or the version tags in
`docs/plans/03`, **this folder wins**.

## Principles

1. **No dates.** Phases gate on exit criteria, never on calendars. A phase is done when
   its exit criterion passes, and the next phase starts only then.
2. **Every phase ends usable.** Hobby projects die in phases that don't. Each version is
   something the owner genuinely uses to learn, daily, before moving on.
3. **Memory before spectacle** (ADR-0004): the learner-memory moat builds before the
   generative canvas. The canvas remains a first-class promise — v0.1 carries one scene
   node as the deliberate morale ration.
4. **Specs freeze before code.** Each phase lists the schemas/specs that must be settled
   before its implementation starts. This discipline already produced docs 8–11; the
   remaining named gates are listed below.
5. **Moats are not deferrable, demos are.** When a phase runs over, cut spectacle, never
   pedagogy-in-protocol, the Journal, or cache discipline.

## Phase map

| Version | Theme | One line | Gate (exit criterion) |
|---|---|---|---|
| **v0.1** | The loop exists | Teach → record → resurface, on the real daemon architecture, with pedagogy enforced in protocol | Owner learns something real; a week later the right reviews resurface; the protocol property tests and the zero-token scripted-agent suite pass |
| **v0.2** | The canvas opens | Full Scene DSL with gate steps, real code execution, measurement of teaching health | The agent teaches binary search by drawing and stepping it, gates included, with zero component generation; review costs zero tokens; offloading metrics show real numbers |
| **v0.3** | It builds its own widgets | T3 generation, trust ladder, compounding component library | Novel visualization request → working interactive component; killed mid-animation → Floor within a frame, session survives; a blessed component reused in a tainted session without re-review |
| **v0.4** | It knows you | Source-grounded learning, planning against mastery, episodic memory, full interop | Doc 4 §9 interop done-criteria pass end-to-end in a real repo; a second human uses TUItor for two weeks and returns voluntarily |
| **v0.5** | It ships | Packaging, onboarding, public launch | A stranger installs from the README in under five minutes and finishes a first lesson |
| **v1.0** | The contract | Frozen public surfaces, extensions (installed rung), workshop mode | Surfaces documented + versioned + deprecation policy; an extension written outside the repo loads and registers a tool |
| post-1.0 | The catalogue | Earned by usage, not ambition | Per-item gates in the v1.0 file |

## Versioning policy

- The app follows 0.x semver: **minor = phase**, patch = fixes within a phase.
- Schemas version independently of the app: the Scene DSL, the Signal catalog, the
  artifact manifest, and the Dispatch protocol (handshake-checked) each carry their own
  explicit version from first use. Evolution is additive; fields are never repurposed.
- Every public surface (the MCP servers, the export formats) is marked **experimental
  until 1.0**, with a changelog from the day it first ships.

## Decision gates (specs/decisions that block phases)

| Gate | Blocks | Status |
|---|---|---|
| Pedagogy prompt draft + provider/model config | v0.1 implementation start | open (implementation-time by choice) |
| Bless-pipeline admission-gate spec | v0.3 start | open (parked deliberately) |
| Ingestion spec (chunking, retrieval, taint flow) | v0.4 start | open (named prerequisite, D-5 addenda) |
| License + public-repo timing | first public push (v0.5 at the latest) | open — owner's call |
| Eedi/LearnLM trial 18079 results (~Jan 2027) | nothing — informs v0.4+ positioning | external |

## How to read a phase file

Each phase file has the same sections: **Goal**, **Prerequisites** (specs that freeze
first), **Work breakdown** (by module, using CONTEXT.md vocabulary), **Build order**
(dependency-sorted within the phase), **Test surface** (what proves it), **Deliberately
out** (the cut list that prevents scope creep), **Exit criteria**, **Risks & watch items**.
Placements marked *(roadmap proposal)* were not dispositioned in the design corpus and
are placed here for the first time — cheap to move, but move them consciously.

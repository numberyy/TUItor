import type { JournalEntry } from "@tuitor/daemon";

// Pedagogy eval metrics (v0.2; roadmap 02 eval harness). EVERYTHING here is extracted from the
// Journal — the flight recorder that already records every Dispatch request + response (ADR-0010).
// So the eval is protocol-level by construction: it observes the same envelopes verification replay
// does, never an LLM-judged score (v1 is honest, small, protocol-only — model-judged scoring comes
// later). Zero network, zero tokens: a JournalEntry[] in, a number bag out.
//
// The metrics the roadmap names:
//   - refusals: how many Dispatch calls the Registrar Refused (the pedagogy rules firing — a healthy
//     lesson has SOME, e.g. reveal-before-attempt; zero means the rules never engaged).
//   - hintDepth: the distribution of hint levels delivered (hint_taken Signals), as a level→count
//     map plus the max depth reached — the offloading-health signal.
//   - reveals / attempts / revealRate: revealed Signals over attempt Signals (the immediate-reveal
//     offload rate, the moat metric).
//   - exitTicketScore: the fraction of exit-ticket attempts that were correct (the retrieval check
//     at session close). Undefined when the lesson had no exit ticket.
//   - encodeBeforeTest: did a non-assessment (encoding) artifact mount for a Concept BEFORE the
//     first SCORED attempt on that Concept (audit P0-5; pre-v1 §2c)? A cold quiz — a scored attempt
//     on a Concept with no prior encoding moment — is the #1 antipattern; this is the CI guard that
//     catches it. True iff every scored-attempt Concept was encoded first; false on a cold-quiz arc;
//     undefined when the lesson had no scored attempt to judge.

export type HintDepth = { byLevel: Record<number, number>; maxLevel: number; total: number };

export type EvalMetrics = {
  refusals: number;
  refusalsByMethod: Record<string, number>;
  hintDepth: HintDepth;
  attempts: number;
  reveals: number;
  revealRate: number | undefined;
  exitTicketAttempts: number;
  exitTicketScore: number | undefined;
  encodeBeforeTest: boolean | undefined;
};

// Encoding-artifact classification mirrors the daemon's encode-before-test gate (dispatch.ts):
// a Scene (any kind) or a flashcard/worked-example prefab AUTHORS an encoding moment; a quiz does
// not. Kept local — the eval reads the Journal, never imports the daemon's private sets.
const ENCODING_PREFABS: ReadonlySet<string> = new Set(["flashcard", "worked-example"]);

// The Concept(s) a journaled mount request is "against", mirroring the daemon's mountConcepts: the
// agent's declared `concept` plus the Concepts the artifact's own `props.item` links (resolved from
// the propose requests already in the Journal). A Concept-less mechanics mount resolves to [].
function mountConceptsOf(
  params: { concept?: string; artifact?: { kind?: string; name?: string; props?: { item?: unknown } } },
  itemConcepts: Map<string, string[]>,
): string[] {
  const concepts = new Set<string>();
  if (typeof params.concept === "string") concepts.add(params.concept);
  const art = params.artifact;
  if (art?.kind === "prefab") {
    const item = art.props?.item;
    if (typeof item === "string") for (const c of itemConcepts.get(item) ?? []) concepts.add(c);
  }
  return [...concepts];
}

// True iff this mount request authored an encoding moment (a Scene, or a flashcard/worked-example
// prefab). A quiz mount is a test, never an encoding — so it never clears the gate for itself.
function isEncodingMount(artifact?: { kind?: string; name?: string }): boolean {
  if (!artifact) return false;
  if (artifact.kind === "scene") return true;
  return artifact.kind === "prefab" && typeof artifact.name === "string" && ENCODING_PREFABS.has(artifact.name);
}

// The Signal shape carried inside a `record` request's params. Only the fields the metrics read are
// named; the Journal stores the whole envelope, we narrow at the read.
type RecordedSignal = {
  kind: string;
  item?: string;
  level?: number;
  context?: string;
  outcome?: { adapter?: string; correct?: boolean };
};

function recordedSignal(entry: JournalEntry): RecordedSignal | undefined {
  if (entry.request.method !== "record") return undefined;
  const params = entry.request.params as { signal?: RecordedSignal };
  return params.signal;
}

export function extractMetrics(journal: JournalEntry[]): EvalMetrics {
  const refusalsByMethod: Record<string, number> = {};
  let refusals = 0;
  const byLevel: Record<number, number> = {};
  let maxLevel = 0;
  let hintTotal = 0;
  let attempts = 0;
  let reveals = 0;
  let exitTicketAttempts = 0;
  let exitTicketCorrect = 0;

  // First pass: item → its linked Concepts, from every ACCEPTED `propose` (the attempt Signal names
  // only the item; its Concepts live on the proposal's conceptLinks). Needed so the encode-before-
  // test pass can scope a scored attempt to the Concept(s) it actually tested.
  const itemConcepts = new Map<string, string[]>();
  for (const entry of journal) {
    if (entry.request.method !== "propose" || entry.response.result.outcome !== "ok") continue;
    const proposal = (entry.request.params as { proposal?: { id?: string; conceptLinks?: string[] } })
      .proposal;
    if (proposal?.id && Array.isArray(proposal.conceptLinks)) {
      itemConcepts.set(proposal.id, proposal.conceptLinks);
    }
  }

  // Encode-before-test (audit P0-5): walk in Journal order. An accepted encoding mount marks its
  // Concept(s) as encoded; the FIRST scored attempt on a Concept is a cold quiz iff that Concept was
  // never encoded earlier. `coldTest` latches true on the first such cold attempt; `anyScored` tracks
  // whether there was any scored attempt to judge at all (else the metric is undefined).
  const encoded = new Set<string>();
  let coldTest = false;
  let anyScored = false;

  for (const entry of journal) {
    // Refusals: a Refused response is the pedagogy rule firing (correct behavior, not an error).
    if (entry.response.result.outcome === "refusal") {
      refusals += 1;
      const m = entry.request.method;
      refusalsByMethod[m] = (refusalsByMethod[m] ?? 0) + 1;
    }
    // An accepted encoding mount (a Scene or a flashcard/worked-example) marks its Concept(s) as
    // encoded this lesson — a later scored attempt on the same Concept is then retrieval practice,
    // not a cold quiz. Tracked in Journal order so encoding genuinely PRECEDED the attempt.
    if (entry.request.method === "mount" && entry.response.result.outcome === "ok") {
      const p = entry.request.params as {
        concept?: string;
        artifact?: { kind?: string; name?: string; props?: { item?: unknown } };
      };
      if (isEncodingMount(p.artifact)) {
        for (const c of mountConceptsOf(p, itemConcepts)) encoded.add(c);
      }
    }
    const signal = recordedSignal(entry);
    if (!signal) continue;
    // Only count signals the Registrar accepted — a Refused record never moved state.
    if (entry.response.result.outcome !== "ok") continue;
    if (signal.kind === "hint_taken" && typeof signal.level === "number") {
      byLevel[signal.level] = (byLevel[signal.level] ?? 0) + 1;
      maxLevel = Math.max(maxLevel, signal.level);
      hintTotal += 1;
    } else if (signal.kind === "revealed") {
      reveals += 1;
    } else if (signal.kind === "attempted") {
      attempts += 1;
      if (signal.context === "exit_ticket") {
        exitTicketAttempts += 1;
        if (signal.outcome?.correct === true) exitTicketCorrect += 1;
      }
      // Encode-before-test: a SCORED in-lesson attempt (not a bare gate prediction; an exit-ticket
      // retrieval at close is by design un-encoded-in-this-pass and excluded). If none of the
      // Concept(s) it tested were encoded earlier this Journal, it is a cold quiz.
      const scored = signal.outcome?.adapter !== undefined && signal.context === "lesson";
      if (scored && typeof signal.item === "string") {
        anyScored = true;
        const concepts = itemConcepts.get(signal.item) ?? [];
        // Unknown-Concept items can't be judged; a known-Concept attempt with no prior encoding is cold.
        if (concepts.length > 0 && !concepts.some((c) => encoded.has(c))) coldTest = true;
      }
    }
  }

  return {
    refusals,
    refusalsByMethod,
    hintDepth: { byLevel, maxLevel, total: hintTotal },
    attempts,
    reveals,
    // revealRate is undefined with no attempts (a 0/0 rate is noise, not signal — mirrors the
    // offloading-metrics floor in the daemon).
    revealRate: attempts > 0 ? reveals / attempts : undefined,
    exitTicketAttempts,
    exitTicketScore: exitTicketAttempts > 0 ? exitTicketCorrect / exitTicketAttempts : undefined,
    // undefined when there was no scored attempt to judge; else true iff no scored attempt was cold.
    encodeBeforeTest: anyScored ? !coldTest : undefined,
  };
}

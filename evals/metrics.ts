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
};

// The Signal shape carried inside a `record` request's params. Only the fields the metrics read are
// named; the Journal stores the whole envelope, we narrow at the read.
type RecordedSignal = {
  kind: string;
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

  for (const entry of journal) {
    // Refusals: a Refused response is the pedagogy rule firing (correct behavior, not an error).
    if (entry.response.result.outcome === "refusal") {
      refusals += 1;
      const m = entry.request.method;
      refusalsByMethod[m] = (refusalsByMethod[m] ?? 0) + 1;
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
  };
}

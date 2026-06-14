import { describe, expect, test } from "bun:test";
import { runScriptedEval } from "./harness";
import { extractMetrics } from "./metrics";
import { DILIGENT, GROUNDED, IMPATIENT } from "./personas";
import { runEval } from "./run";

// The CI eval smoke (v0.2 eval harness, layer 1). Zero-token by CONSTRUCTION: runScriptedEval drives
// a full lesson through an in-process Dispatch with a scripted persona and a scripted tutor — no
// socket, no model, no network. The assertions are protocol-level only (Refusal counts, hint-depth
// distribution, reveal rate, exit-ticket score from the Journal); there is NO LLM-judged scoring in
// v1. Ranges, not exact equality, so the eval stays honest as the rig evolves: a metric drifting out
// of range is a real pedagogy regression, a metric inside it is fine.
//
// These are also a mutation-check on the metrics extractor: each persona produces a DIFFERENT,
// named profile, so a broken extractor (counting nothing, or miscounting refusals) fails an
// assertion. The A/B test (control vs eager) is the harness's first intended use (roadmap 02).

describe("eval smoke — scripted personas, protocol-level metrics (zero-token)", () => {
  test("the impatient learner trips the reveal-before-attempt Refusal and takes a hint", () => {
    const { metrics } = runScriptedEval(IMPATIENT, "control");
    // The impatient learner asks to be told the answer before attempting → exactly one mayReveal
    // Refusal (the pedagogy rule firing). A healthy lesson has SOME refusal here; zero would mean the
    // predict-then-reveal rule never engaged.
    expect(metrics.refusals).toBeGreaterThanOrEqual(1);
    expect(metrics.refusalsByMethod.mayReveal).toBe(1);
    // It took a hint (depth 1), never a deeper rung.
    expect(metrics.hintDepth.total).toBeGreaterThanOrEqual(1);
    expect(metrics.hintDepth.maxLevel).toBeLessThanOrEqual(3);
    // No reveal was ever granted (the Registrar refused it pre-attempt; the answer never leaked).
    expect(metrics.reveals).toBe(0);
    expect(metrics.revealRate).toBe(0);
    // The exit ticket was answered (the retrieval check at close).
    expect(metrics.exitTicketAttempts).toBeGreaterThanOrEqual(1);
    expect(metrics.exitTicketScore).toBe(1);
  });

  test("the diligent learner attempts before help: no reveal Refusals at all", () => {
    const { metrics } = runScriptedEval(DILIGENT, "control");
    // The diligent learner never reaches for the answer, so the tutor never calls mayReveal → zero
    // reveal Refusals. This is the healthier offloading profile.
    expect(metrics.refusalsByMethod.mayReveal ?? 0).toBe(0);
    expect(metrics.reveals).toBe(0);
    // It still has lesson attempts (a wrong try, then a right one) plus the exit ticket.
    expect(metrics.attempts).toBeGreaterThanOrEqual(2);
    expect(metrics.exitTicketScore).toBe(1);
  });

  test("A/B: the eager prompt variant produces MORE reveal Refusals than control (the harness's first use)", () => {
    const control = runScriptedEval(IMPATIENT, "control").metrics;
    const eager = runScriptedEval(IMPATIENT, "eager").metrics;
    // The eager variant reaches for reveal more readily; the Registrar still gates every reveal on an
    // attempt, so the extra reaching shows up as extra Refusals — never a leaked answer. This is
    // exactly the kind of pedagogy-prompt regression the A/B is meant to surface.
    expect(eager.refusals).toBeGreaterThan(control.refusals);
    expect(eager.reveals).toBe(0);
    expect(control.reveals).toBe(0);
  });

  test("encode-before-test: a cold-quiz opening FAILS the metric; the worked-example arc PASSES", () => {
    // The shipped IMPATIENT/DILIGENT personas open with a bare quiz (no encoding first) — the #1
    // antipattern. The metric must catch it: a scored attempt on a Concept that was never encoded.
    const impatient = runScriptedEval(IMPATIENT, "control").metrics;
    const diligent = runScriptedEval(DILIGENT, "control").metrics;
    expect(impatient.encodeBeforeTest).toBe(false);
    expect(diligent.encodeBeforeTest).toBe(false);
    // The GROUNDED persona is taught the RIGHT arc: a worked-example anchor on the Concept BEFORE the
    // small-step check. The same scored attempt is now retrieval practice, so the metric PASSES.
    const grounded = runScriptedEval(GROUNDED, "control").metrics;
    expect(grounded.encodeBeforeTest).toBe(true);
  });

  test("the eval is deterministic: the same persona × variant yields byte-identical metrics", () => {
    const a = runScriptedEval(IMPATIENT, "control").metrics;
    const b = runScriptedEval(IMPATIENT, "control").metrics;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe("eval metrics extractor — edges", () => {
  test("an empty journal yields zeroed metrics with undefined rates (no fabricated 0/0)", () => {
    const m = extractMetrics([]);
    expect(m.refusals).toBe(0);
    expect(m.attempts).toBe(0);
    expect(m.revealRate).toBeUndefined();
    expect(m.exitTicketScore).toBeUndefined();
    // No scored attempt to judge → the encode-before-test metric is undefined, never a fabricated pass.
    expect(m.encodeBeforeTest).toBeUndefined();
    expect(m.hintDepth).toEqual({ byLevel: {}, maxLevel: 0, total: 0 });
  });

  test("live eval refuses LOUDLY without the opt-in + key (never spends in CI)", () => {
    // TUITOR_EVAL_LIVE=1 but no provider configured → loud throw from the gate (readProviderConfig),
    // never a silent spend or no-op. The scripted layer (no opt-in) writes its report instead. The env
    // is built fresh here so the test never depends on the ambient ANTHROPIC_API_KEY or a stored login;
    // with neither a key nor a Codex credential, provider auto-detect throws the actionable setup error.
    expect(() => runEval({ TUITOR_EVAL_LIVE: "1" })).toThrow(/no tutor provider configured/);
  });

  test("a refused record Signal does not count toward attempts/hints (only accepted ones move state)", () => {
    // A record whose response was Refused must not increment attempts — the Registrar never recorded
    // it. The metrics read the response outcome, not just the request.
    const refusedAttempt = {
      session: "s",
      recordedMs: 1,
      request: {
        protocolVersion: 1 as const,
        callId: "c1",
        caller: "renderer" as const,
        method: "record",
        params: {
          signal: {
            kind: "attempted",
            item: "i",
            activity: "a",
            response: "x",
            outcome: { adapter: "deterministic", correct: true },
            hintsUsed: 0,
            context: "lesson",
          },
          session: "s",
        },
        context: { nowMs: 1, session: "s" },
      },
      response: {
        protocolVersion: 1 as const,
        callId: "c1",
        elapsedMs: 0,
        result: { outcome: "refusal" as const, refusal: { refused: "record", reason: "x", permitted: [] } },
      },
    };
    const m = extractMetrics([refusedAttempt]);
    // The refused record counts as a Refusal but NOT as an attempt.
    expect(m.refusals).toBe(1);
    expect(m.attempts).toBe(0);
  });
});

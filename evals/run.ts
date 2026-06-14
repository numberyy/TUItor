import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readProviderConfig } from "@tuitor/agent";
import { runScriptedEval } from "./harness";
import type { EvalMetrics } from "./metrics";
import { PERSONAS, type PromptVariant } from "./personas";

// The eval CLI (`bun run eval`). It has two layers, and the LIVE (LLM-as-learner) layer is gated
// LOUDLY: it costs tokens, so it NEVER runs in CI and refuses to run without an explicit opt-in
// (TUITOR_EVAL_LIVE=1) AND a real provider key. Without the opt-in it runs the SCRIPTED layer (the
// same zero-token rig the smoke test uses) and writes its metrics report — so a developer can always
// regenerate the report with no tokens, and only spends when they ask for it on purpose.
//
// First intended use (roadmap 02): A/B the pedagogy prompt. The harness accepts a `variant` so the
// report compares control vs eager side by side. The report is written to evals/results/ (gitignored)
// — the eval is observability, never a checked-in artifact.

const RESULTS = join(import.meta.dir, "results");

type ReportRow = { persona: string; variant: PromptVariant; metrics: EvalMetrics; journalSize: number };

function scriptedReport(): ReportRow[] {
  const variants: PromptVariant[] = ["control", "eager"];
  const rows: ReportRow[] = [];
  for (const persona of Object.values(PERSONAS)) {
    for (const variant of variants) {
      rows.push(runScriptedEval(persona, variant));
    }
  }
  return rows;
}

// The LIVE layer's gate. The live LLM-as-learner driver is NOT built in v1 (it needs a real model
// loop driving the persona prompt against the tutor — a follow-up); v1 ships the gate + the loud
// refusal so the surface is honest and the opt-in is already in place. When asked to run live without
// the opt-in or a key, we refuse LOUDLY rather than silently spending or silently no-opping.
function assertLiveGate(env: Record<string, string | undefined>): void {
  if (env.TUITOR_EVAL_LIVE !== "1") {
    throw new Error(
      "live eval (LLM-as-learner) is opt-in only: set TUITOR_EVAL_LIVE=1 to spend tokens. " +
        "Without it, `bun run eval` runs the zero-token scripted layer.",
    );
  }
  // A real provider key must be present (readProviderConfig throws loudly if not). The key lives in
  // env only and leaves the machine only as the model call (local-first).
  readProviderConfig(env);
}

export function runEval(env: Record<string, string | undefined>): ReportRow[] {
  const live = env.TUITOR_EVAL_LIVE === "1";
  if (live) {
    // Validate the gate (throws loudly if the opt-in or key is missing/invalid). The live driver
    // itself is a v1.x follow-up; today the gate is enforced and the scripted report still writes, so
    // the opt-in path is never a silent no-op — it fails loud on a missing key, succeeds with a clear
    // "live driver not yet wired" note otherwise.
    assertLiveGate(env);
    throw new Error(
      "live LLM-as-learner driver is not wired in v1 (the gate + report are). Run without " +
        "TUITOR_EVAL_LIVE for the zero-token scripted report.",
    );
  }
  const rows = scriptedReport();
  mkdirSync(RESULTS, { recursive: true });
  const out = join(RESULTS, "scripted.json");
  writeFileSync(out, `${JSON.stringify(rows, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} eval rows to ${out}\n`);
  for (const r of rows) {
    const m = r.metrics;
    process.stdout.write(
      `${r.persona}/${r.variant}: refusals=${m.refusals} hintDepth.max=${m.hintDepth.maxLevel} ` +
        `revealRate=${m.revealRate ?? "n/a"} exitTicket=${m.exitTicketScore ?? "n/a"} ` +
        `encodeBeforeTest=${m.encodeBeforeTest ?? "n/a"}\n`,
    );
  }
  return rows;
}

if (import.meta.main) {
  runEval(process.env);
}

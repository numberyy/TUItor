import {
  assertTutorConfigured,
  type CodexAuthStatus,
  codexAuthStatus,
  DEFAULT_PROVIDER,
} from "@tuitor/agent";
import { resolvePaths } from "@tuitor/daemon";

// `tuitor doctor` (v0.5 "It ships" first-run experience): a plain-readable health report so a learner
// can tell, before a lesson, whether their terminal renders the TUI well and whether the tutor will
// actually answer — or exactly what to run if not. The bug it heads off: a logged-in learner who never
// set TUITOR_AGENT_PROVIDER used to hit an infinite "tutor is thinking" frame; doctor names the fix.
//
// Two halves, both honest:
//   TERMINAL — truecolor, TERM, multiplexer, and the degradation note (alt-screen default; split-footer
//     via TUITOR_SCREEN_MODE; braille charts need glyph coverage). Reads env only, so it runs on a dumb
//     terminal (the degradation ladder always lands somewhere useful).
//   TUTOR — which provider resolves (or the actionable error), the Codex credential presence + the
//     non-secret accountId (NEVER the token), whether ANTHROPIC_API_KEY is set.
// Then a clear "you are good to go" or the exact next step. doctor NEVER throws — it REPORTS a missing
// provider; the resolution is computed in the thin command and handed in, so the formatter is a pure
// function of (env, status), testable with no process globals or filesystem.

// What the thin command resolves and hands the pure formatter. `provider` is the resolved tutor
// provider id (non-secret) when it resolves, else undefined; `error` is readProviderConfig's actionable
// message when it does not. `codex` is the non-secret auth status (presence + accountId, never a token).
export type DoctorStatus = {
  provider?: string;
  error?: string;
  codex: CodexAuthStatus;
};

function truecolor(env: Record<string, string | undefined>): boolean {
  const c = env.COLORTERM;
  return c === "truecolor" || c === "24bit";
}

function multiplexer(env: Record<string, string | undefined>): string | undefined {
  if (env.TMUX !== undefined && env.TMUX.length > 0) return "tmux";
  if (env.STY !== undefined && env.STY.length > 0) return "screen";
  return undefined;
}

export function buildDoctorReport(
  env: Record<string, string | undefined>,
  status: DoctorStatus,
): string {
  const lines: string[] = ["tuitor doctor", "", "TERMINAL"];
  lines.push(
    `  truecolor: ${truecolor(env) ? "yes" : `no (COLORTERM=${env.COLORTERM ?? "unset"})`}`,
  );
  lines.push(`  TERM: ${env.TERM ?? "unset"}`);
  const mux = multiplexer(env);
  lines.push(`  multiplexer: ${mux ?? "none"}`);
  const mode = env.TUITOR_SCREEN_MODE === "split-footer" ? "split-footer" : "alternate-screen";
  lines.push(`  screen mode: ${mode}`);
  lines.push(
    "  note: alt-screen is the default; opt into split-footer with TUITOR_SCREEN_MODE=split-footer.",
  );
  lines.push("  note: braille charts need a font with Unicode braille glyph coverage to render.");

  lines.push("", "TUTOR");
  if (status.provider !== undefined) {
    lines.push(`  provider: ${status.provider} (resolves)`);
  } else {
    lines.push(`  provider: NOT CONFIGURED — ${status.error ?? "no tutor provider configured"}`);
  }
  lines.push(
    `  Codex credential: ${
      status.codex.configured
        ? `present${status.codex.accountId ? ` (account ${status.codex.accountId})` : ""}`
        : "none (run `tuitor login`)"
    }`,
  );
  lines.push(`  ANTHROPIC_API_KEY: ${(env.ANTHROPIC_API_KEY?.length ?? 0) > 0 ? "set" : "unset"}`);

  lines.push("");
  if (status.provider !== undefined) {
    lines.push(`You are good to go — the tutor will run on ${status.provider}.`);
  } else {
    lines.push(
      "Next step: run `tuitor login` to sign in to ChatGPT/Codex, " +
        `or set ANTHROPIC_API_KEY (then use the default ${DEFAULT_PROVIDER} provider).`,
    );
  }
  return lines.join("\n");
}

// Resolve the (env, status) the pure report needs, then print it. NEVER throws on a missing provider:
// readProviderConfig is run through assertTutorConfigured in a try/catch and the actionable message is
// REPORTED, not raised. The Codex auth read is token-free (presence + accountId only). The data dir is
// threaded into env so provider auto-detect reads the same auth.json the daemon's agent child will.
export function runDoctor(
  env: Record<string, string | undefined> = process.env,
  out: (s: string) => void = (s) => process.stdout.write(s),
): void {
  const { dataDir } = resolvePaths(env);
  const envWithDir = { ...env, TUITOR_DATA_DIR: dataDir };
  let provider: string | undefined;
  let error: string | undefined;
  try {
    provider = assertTutorConfigured(envWithDir).provider;
  } catch (e) {
    error = (e as Error).message;
  }
  const status: DoctorStatus = { provider, error, codex: codexAuthStatus(dataDir) };
  out(`${buildDoctorReport(envWithDir, status)}\n`);
}

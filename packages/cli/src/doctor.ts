import {
  assertTutorConfigured,
  CODEX_PROVIDER,
  type CodexAuthStatus,
  codexAuthStatus,
  DEFAULT_PROVIDER,
  verifyCodexCredential,
} from "@tuitor/agent";
import { resolvePaths } from "@tuitor/daemon";

// `tuitor doctor` (v0.5 "It ships" first-run experience): a plain-readable health report so a learner
// can tell, before a lesson, whether their terminal renders the TUI well and whether the tutor will
// actually answer — or exactly what to run if not. The bug it heads off: a logged-in learner who never
// set TUITOR_AGENT_PROVIDER used to hit an infinite "tutor is thinking" frame; doctor names the fix.
//
// Two halves, both honest:
//   TERMINAL — truecolor, TERM, multiplexer, and the degradation note (alt-screen default; split-footer
//     via TUITOR_SCREEN_MODE; charts render as opentui-native high-res block glyphs on a graphics-capable
//     terminal — NOT the kitty/sixel protocol — else braille, which needs glyph coverage). Reads env only,
//     so it runs on a dumb terminal (the degradation ladder always lands somewhere useful).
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
  // A LIVE credential check (codex: a real OAuth refresh). Undefined when not applicable (no provider,
  // or an apiKey provider whose key is validated on first use). When present and `ok:false`, the verdict
  // is NOT "good to go" — presence resolved but the credential will fail, the swallowed-error regression.
  liveCheck?: { ok: boolean; detail: string };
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
  lines.push(
    "  note: charts render as high-res block glyphs on a graphics-capable terminal (kitty/WezTerm/iTerm2)",
  );
  lines.push(
    "        — opentui's native supersampled blit, NOT the kitty/sixel image protocol; everywhere else",
  );
  lines.push(
    "        they fall back to braille; braille charts need a font with Unicode braille glyph coverage.",
  );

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
  if (status.liveCheck !== undefined) {
    lines.push(
      `  credential check: ${
        status.liveCheck.ok
          ? `OK — ${status.liveCheck.detail}`
          : `FAILED — ${status.liveCheck.detail}`
      }`,
    );
  }

  lines.push("");
  // "Good to go" requires BOTH that a provider resolves AND (when a live check ran) that it passed —
  // presence alone is what made doctor say "good to go" over a dead OAuth token. A live check that
  // failed gets the actionable re-auth step, not the green light.
  const liveOk = status.liveCheck?.ok ?? true;
  if (status.provider !== undefined && liveOk) {
    lines.push(`You are good to go — the tutor will run on ${status.provider}.`);
  } else if (status.provider !== undefined && status.liveCheck && !status.liveCheck.ok) {
    lines.push(
      `Your ${status.provider} sign-in needs attention — ${status.liveCheck.detail}.`,
      "Run `tuitor login` to re-authenticate (ChatGPT/Codex), then `tuitor doctor` again.",
    );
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
export async function runDoctor(
  env: Record<string, string | undefined> = process.env,
  out: (s: string) => void = (s) => process.stdout.write(s),
  // The live credential check, injectable so tests run network-free (the default makes pi's real OAuth
  // refresh). Only invoked for the Codex provider — the one whose presence does not imply validity.
  verify: (dataDir: string) => Promise<{ ok: boolean; detail: string }> = verifyCodexCredential,
): Promise<void> {
  const { dataDir } = resolvePaths(env);
  const envWithDir = { ...env, TUITOR_DATA_DIR: dataDir };
  let provider: string | undefined;
  let error: string | undefined;
  try {
    provider = assertTutorConfigured(envWithDir).provider;
  } catch (e) {
    error = (e as Error).message;
  }
  const liveCheck = provider === CODEX_PROVIDER ? await verify(dataDir) : undefined;
  const status: DoctorStatus = { provider, error, codex: codexAuthStatus(dataDir), liveCheck };
  out(`${buildDoctorReport(envWithDir, status)}\n`);
}

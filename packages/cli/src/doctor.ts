import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import {
  CODEX_PROVIDER,
  type CodexAuthStatus,
  codexAuthStatus,
  DEFAULT_PROVIDER,
  type ProviderModelConfig,
  probeModel,
  readProviderConfig,
  verifyCodexCredential,
} from "@tuitor/agent";
import { resolvePaths } from "@tuitor/daemon";
import { UsageReport } from "@tuitor/schemas";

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
//   TUTOR — which provider and model resolve (or the actionable error), a live check that the model
//     answers, the Codex credential presence + the non-secret accountId (NEVER the token), whether
//     ANTHROPIC_API_KEY is set.
//   CACHE — whether the provider prompt cache is actually hitting. ADR-0011's whole economics rests
//     on the frozen prefix being cache-read every turn; nothing else measures it, so a silent miss
//     re-bills the full prefix on every wake. Doctor reads the most recent session's journaled
//     reportUsage rows (the durable record — the daemon's in-memory cumulative dies with the session)
//     and reports the read-from-cache share of input-side tokens. Three honest outcomes: a measured
//     number; a WARNING when reads are ~0 across turns (the frozen-prefix promise is being broken
//     somewhere); or "provider reports no cache telemetry" when the payloads carried no cache fields
//     at all — NEVER a faked number in that case.
// Then a clear "you are good to go" or the exact next step. doctor NEVER throws — it REPORTS a missing
// provider; the resolution is computed in the thin command and handed in, so the formatter is a pure
// function of (env, status), testable with no process globals or filesystem.

// What the thin command resolves and hands the pure formatter. `provider` is the resolved tutor
// provider id (non-secret) when it resolves, else undefined; `error` is readProviderConfig's actionable
// message when it does not. `codex` is the non-secret auth status (presence + accountId, never a token).
export type DoctorStatus = {
  provider?: string;
  // The resolved tutor model (present whenever `provider` is): its id and reasoning effort.
  model?: { id: string; reasoningEffort?: string };
  error?: string;
  codex: CodexAuthStatus;
  // A LIVE credential check (codex: a real OAuth refresh). Undefined when not applicable (no provider,
  // or an apiKey provider whose key is validated on first use). When present and `ok:false`, the verdict
  // is NOT "good to go" — presence resolved but the credential will fail, the swallowed-error regression.
  liveCheck?: { ok: boolean; detail: string };
  // A LIVE model check: one tiny request to that model. Undefined when it did not run (no provider, or
  // the credential check failed first). `ok:false` means the tutor cannot answer — the account may not
  // use the model, or pi's catalog does not list it — so the verdict is NOT "good to go".
  modelCheck?: { ok: boolean; detail: string };
  // The prompt-cache health read off the journal (ADR-0011 economics made measurable). Optional so
  // the pure formatter stays callable without it (and older callers change nothing — additive);
  // runDoctor always supplies it. Telemetry only: it never gates the "good to go" verdict.
  cache?: CacheHealth;
};

// The four honest states of the prompt-cache read. `no-usage` = no journaled reportUsage rows yet
// (fresh install, or only scripted-adapter sessions — which spend no tokens and report nothing).
// `unreadable` = the journal DB exists but could not be read; the error is REPORTED, never swallowed.
// `no-telemetry` = usage was reported but no row carried cache fields — the provider payload exposes
// none, and doctor says exactly that instead of faking a number. `measured` = real numbers from the
// most recent session that reported usage: turns counted over rows WITH cache fields, token sums,
// and the hit ratio readTokens / (freshTokens + readTokens + writeTokens) — the share of all
// input-side tokens the provider read from cache (providers bill the three buckets separately;
// `freshTokens` is the uncached inputTokens).
export type CacheHealth =
  | { kind: "no-usage" }
  | { kind: "unreadable"; detail: string }
  | { kind: "no-telemetry"; turns: number }
  | {
      kind: "measured";
      turns: number;
      readTokens: number;
      writeTokens: number;
      freshTokens: number;
      hitRatio: number;
    };

// Fold one session's journaled usage reports into a CacheHealth. Pure — the fixture-testable core.
// Rows without cache fields are excluded from the measurement (they carry no cache signal either
// way); a session where NO row has them is `no-telemetry`. The all-zero edge (every telemetry row
// reports 0/0/0 tokens) has no denominator to compute a ratio from — that degrades to
// `no-telemetry` too, because a ratio over zero tokens would be a fabricated number.
export function analyzeCacheHealth(reports: UsageReport[]): CacheHealth {
  if (reports.length === 0) return { kind: "no-usage" };
  const telemetry = reports.filter(
    (r) => r.cacheReadTokens !== undefined || r.cacheWriteTokens !== undefined,
  );
  if (telemetry.length === 0) return { kind: "no-telemetry", turns: reports.length };
  const readTokens = telemetry.reduce((n, r) => n + (r.cacheReadTokens ?? 0), 0);
  const writeTokens = telemetry.reduce((n, r) => n + (r.cacheWriteTokens ?? 0), 0);
  const freshTokens = telemetry.reduce((n, r) => n + r.inputTokens, 0);
  const denominator = freshTokens + readTokens + writeTokens;
  if (denominator === 0) return { kind: "no-telemetry", turns: reports.length };
  return {
    kind: "measured",
    turns: telemetry.length,
    readTokens,
    writeTokens,
    freshTokens,
    hitRatio: readTokens / denominator,
  };
}

// A broken cache: two or more measured turns and essentially nothing read back. The FIRST turn of a
// session legitimately reads nothing (it writes the cache), so one turn proves nothing; from the
// second turn on, the frozen prefix should be a cache read — ~0 across turns means the promise is
// being broken somewhere (a mutating tool list or prefix busts the cache; ADR-0011).
export function cacheBroken(cache: CacheHealth): boolean {
  return cache.kind === "measured" && cache.turns >= 2 && cache.hitRatio < 0.01;
}

// Read the most recent session's journaled reportUsage rows and fold them (analyzeCacheHealth).
// Reads the daemon's SQLite directly, read-only — WAL allows this alongside a live daemon, and
// doctor must work with no daemon running at all. A missing DB is a fresh install (`no-usage`);
// a DB that exists but cannot be read or parsed is REPORTED as `unreadable` with the error message
// (doctor never throws, and never swallows — the failure becomes the report).
export function readCacheHealth(dbPath: string): CacheHealth {
  if (!existsSync(dbPath)) return { kind: "no-usage" };
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const rows = db
        .query<{ request: string }, []>(
          `SELECT request FROM journal
           WHERE method = 'reportUsage' AND session_id = (
             SELECT session_id FROM journal
             WHERE method = 'reportUsage' AND session_id IS NOT NULL
             ORDER BY id DESC LIMIT 1
           )
           ORDER BY id`,
        )
        .all();
      const reports = rows.map((r) =>
        UsageReport.parse((JSON.parse(r.request) as { params?: unknown }).params),
      );
      return analyzeCacheHealth(reports);
    } finally {
      db.close();
    }
  } catch (e) {
    return { kind: "unreadable", detail: (e as Error).message };
  }
}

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
  if (status.model !== undefined) {
    const effort = status.model.reasoningEffort
      ? ` (reasoning ${status.model.reasoningEffort})`
      : "";
    lines.push(`  model: ${status.model.id}${effort}`);
  }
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
  if (status.modelCheck !== undefined) {
    lines.push(
      `  model check: ${
        status.modelCheck.ok
          ? `OK — ${status.modelCheck.detail}`
          : `FAILED — ${status.modelCheck.detail}`
      }`,
    );
  }

  // The prompt-cache health (ADR-0011 economics). Rendered only when the thin command supplied a
  // read (runDoctor always does; a bare formatter call without one prints no CACHE section).
  if (status.cache !== undefined) {
    lines.push("", "CACHE", ...cacheLines(status.cache));
  }

  lines.push("");
  // "Good to go" requires that a provider resolves AND that every live check that ran passed —
  // presence alone is what made doctor say "good to go" over a dead OAuth token and over a model the
  // account may not use. A failed check gets its actionable step, not the green light.
  const liveOk = status.liveCheck?.ok ?? true;
  if (status.provider !== undefined && status.modelCheck && !status.modelCheck.ok) {
    lines.push(
      `The tutor cannot use the model ${status.model?.id ?? ""} on ${status.provider} — ${status.modelCheck.detail}.`,
      (env.TUITOR_AGENT_MODEL?.length ?? 0) > 0
        ? "Unset TUITOR_AGENT_MODEL to use the default, or set it to a model your account can use."
        : "Set TUITOR_AGENT_MODEL to a model your account can use.",
    );
  } else if (status.provider !== undefined && liveOk) {
    lines.push(
      `You are good to go — the tutor will run on ${status.provider}${
        status.model ? ` with ${status.model.id}` : ""
      }.`,
    );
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

// The CACHE section body: one measured line, or the one honest sentence for each non-measured
// state. The broken-cache WARNING names what it means economically (every turn re-bills the full
// prefix) and where to look (the frozen prefix / tool list must be changing between turns) — a
// number with no diagnosis would leave the reader nowhere.
function cacheLines(cache: CacheHealth): string[] {
  switch (cache.kind) {
    case "no-usage":
      return ["  prompt cache: no session usage recorded yet (runs after your first lesson)"];
    case "unreadable":
      return [`  prompt cache: could not read the journal — ${cache.detail}`];
    case "no-telemetry":
      return [
        `  prompt cache: provider reports no cache telemetry (${cache.turns} turn${
          cache.turns === 1 ? "" : "s"
        } of usage, no cache fields) — cache health cannot be measured`,
      ];
    case "measured": {
      const pct = `${Math.round(cache.hitRatio * 100)}%`;
      const line =
        `  prompt cache (last session, ${cache.turns} turn${cache.turns === 1 ? "" : "s"}): ` +
        `${pct} of input tokens read from cache ` +
        `(${cache.readTokens} read / ${cache.writeTokens} written / ${cache.freshTokens} uncached)`;
      if (cacheBroken(cache)) {
        return [
          line,
          "  WARNING: the cache never hit across the session's turns — every turn re-billed the",
          "  full prefix. The frozen-prefix promise (frozen tool list, append-only context) is",
          "  being broken somewhere between turns.",
        ];
      }
      if (cache.turns === 1) {
        return [
          line,
          "  note: a single measured turn proves nothing — the first turn always writes the cache.",
        ];
      }
      return [line];
    }
  }
}

// Resolve the (env, status) the pure report needs, then print it. NEVER throws on a missing provider:
// readProviderConfig is run in a try/catch and the actionable message is REPORTED, not raised. The
// Codex auth read is token-free (presence + accountId only). The data dir is threaded into env so
// provider auto-detect reads the same auth.json the daemon's agent child will.
export async function runDoctor(
  env: Record<string, string | undefined> = process.env,
  out: (s: string) => void = (s) => process.stdout.write(s),
  // The live credential check, injectable so tests run network-free (the default makes pi's real OAuth
  // refresh). Only invoked for the Codex provider — the one whose presence does not imply validity.
  verify: (dataDir: string) => Promise<{ ok: boolean; detail: string }> = verifyCodexCredential,
  // The live model check, injectable for the same reason (the default sends one tiny request). Runs
  // only after the credential check passed, so a dead token is reported as a sign-in problem.
  probe: (
    config: ProviderModelConfig,
    dataDir: string,
  ) => Promise<{ ok: boolean; detail: string }> = probeModel,
): Promise<void> {
  const { dataDir, dbPath } = resolvePaths(env);
  const envWithDir = { ...env, TUITOR_DATA_DIR: dataDir };
  let config: ProviderModelConfig | undefined;
  let error: string | undefined;
  try {
    config = readProviderConfig(envWithDir);
  } catch (e) {
    error = (e as Error).message;
  }
  const provider = config?.provider;
  const liveCheck = provider === CODEX_PROVIDER ? await verify(dataDir) : undefined;
  const modelCheck =
    config !== undefined && (liveCheck?.ok ?? true) ? await probe(config, dataDir) : undefined;
  const status: DoctorStatus = {
    provider,
    model: config && { id: config.model, reasoningEffort: config.reasoningEffort },
    modelCheck,
    error,
    codex: codexAuthStatus(dataDir),
    liveCheck,
    // The cache-health read is journal-only and read-only (readCacheHealth): safe with or without
    // a live daemon, and it reports its own failure inside the CacheHealth rather than throwing.
    cache: readCacheHealth(dbPath),
  };
  out(`${buildDoctorReport(envWithDir, status)}\n`);
}

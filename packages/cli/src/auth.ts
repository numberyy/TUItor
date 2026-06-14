import {
  assertTutorConfigured,
  CODEX_PROVIDER,
  type CodexAuthStatus,
  codexAuthPath,
  codexAuthStatus,
  codexLogout,
  type DeviceCodeLogin,
  importFromCodexHome,
  piDeviceCodeLogin,
  runCodexLogin,
} from "@tuitor/agent";
import { resolvePaths } from "@tuitor/daemon";

// The Codex auth command surface: `tuitor login` (device-code browser flow), `tuitor login
// --from-codex` (import the Codex CLI's own credential), `tuitor logout`, and `tuitor whoami`. The
// credential persists under the daemon data dir (resolvePaths) so the tutor loop reads it; the token
// is never printed (local-first — only presence + account id ever reach stdout). The device-flow
// function is injected so the persistence + reporting logic is testable with a fake that returns a
// credential immediately; production injects pi's real device flow (a browser approval).

// A minimal output sink so the command logic stays free of process globals and is testable. Defaults
// to stdout/stderr in production.
export type AuthIO = {
  out: (s: string) => void;
  err: (s: string) => void;
};

const stdio: AuthIO = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
};

// Run the device-code login: print the verification URL + user code for the human to approve in a
// browser, poll to completion (inside the injected flow), and persist the credential. The token
// never touches stdout — only the approval URL/code and a non-secret confirmation.
export async function runLogin(
  env: Record<string, string | undefined> = process.env,
  io: AuthIO = stdio,
  login: DeviceCodeLogin = piDeviceCodeLogin,
): Promise<void> {
  const { dataDir } = resolvePaths(env);
  io.out("Starting Codex (ChatGPT) login...\n");
  const { accountId } = await runCodexLogin(
    dataDir,
    (info) => {
      io.out(
        `\nTo authorize, open ${info.verificationUri} in a browser and enter this code:\n\n` +
          `    ${info.userCode}\n\n` +
          "Waiting for approval...\n",
      );
    },
    login,
  );
  io.out(
    `\nLogged in to Codex${accountId ? ` (account ${accountId})` : ""}.\n` +
      `Credential stored at ${codexAuthPath(dataDir)}.\n` +
      `Run with TUITOR_AGENT_PROVIDER=${CODEX_PROVIDER} to use it.\n`,
  );
}

// Import the Codex CLI's credential (~/.codex/auth.json) into the daemon data dir. The refresh token
// stays valid (pi uses the same public Codex client id), so the imported credential refreshes itself
// on first use. Fails loud if the source file is absent.
export async function runLoginFromCodex(
  env: Record<string, string | undefined> = process.env,
  io: AuthIO = stdio,
  sourcePath?: string,
): Promise<void> {
  const { dataDir } = resolvePaths(env);
  const { accountId } = await importFromCodexHome(dataDir, sourcePath);
  io.out(
    `Imported Codex credential (account ${accountId}) into ${codexAuthPath(dataDir)}.\n` +
      `Run with TUITOR_AGENT_PROVIDER=${CODEX_PROVIDER} to use it.\n`,
  );
}

// Delete the stored Codex credential. Idempotent: a logout with nothing stored is not an error.
export function runLogout(
  env: Record<string, string | undefined> = process.env,
  io: AuthIO = stdio,
): void {
  const { dataDir } = resolvePaths(env);
  const { removed } = codexLogout(dataDir);
  io.out(removed ? "Logged out of Codex.\n" : "No Codex credential was stored.\n");
}

// Format the non-secret auth status for `tuitor whoami`. Shows the provider and whether a credential
// is present (and its account id), never the token values.
export function formatWhoami(status: CodexAuthStatus): string {
  if (!status.configured) {
    return `not logged in (${status.provider}). Run \`tuitor login\` to authenticate.`;
  }
  return `logged in: ${status.provider}${status.accountId ? ` (account ${status.accountId})` : ""}`;
}

export function runWhoami(
  env: Record<string, string | undefined> = process.env,
  io: AuthIO = stdio,
): void {
  const { dataDir } = resolvePaths(env);
  io.out(`${formatWhoami(codexAuthStatus(dataDir))}\n`);
}

// The live-session pre-flight (v0.5 first-run robustness): before a command spawns the agent and
// opens the alt-screen, verify the tutor provider RESOLVES (the SAME readProviderConfig the daemon's
// agent child runs). The data dir is threaded through env so auto-detect reads the same auth.json the
// daemon's child will. On a misconfig it prints readProviderConfig's actionable message to stderr and
// returns false; the caller exits(1) BEFORE the alt-screen — so a never-configured learner gets a
// clear setup message instead of an infinite "tutor is thinking" frame. Returns true when the tutor
// is configured (the session may proceed). The secret is never printed (only the resolution checked).
export function tutorConfiguredOrReport(
  env: Record<string, string | undefined> = process.env,
  io: AuthIO = stdio,
): boolean {
  const { dataDir } = resolvePaths(env);
  try {
    assertTutorConfigured({ ...env, TUITOR_DATA_DIR: dataDir });
    return true;
  } catch (e) {
    io.err(`${(e as Error).message}\n`);
    return false;
  }
}

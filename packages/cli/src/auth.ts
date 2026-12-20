import {
  codexAuthPath,
  codexAuthStatus,
  codexLogout,
  readProviderConfig,
  runCodexLogin,
} from "@tuitor/agent";
import { resolvePaths } from "@tuitor/daemon/paths";

// The Codex auth command surface: `tuitor login` (device-code browser flow), `tuitor logout`, and
// `tuitor whoami`. The credential persists under the daemon data dir (resolvePaths) so the tutor loop
// reads it; the token is never printed (local-first — only presence + account id ever reach stdout).

// Run the device-code login: print the verification URL + user code for the human to approve in a
// browser, poll to completion (inside pi's flow), and persist the credential. The token never touches
// stdout — only the approval URL/code and a non-secret confirmation.
export async function runLogin(): Promise<void> {
  const { dataDir } = resolvePaths(process.env);
  process.stdout.write("Starting Codex (ChatGPT) login...\n");
  const { accountId } = await runCodexLogin(dataDir, (info) => {
    process.stdout.write(
      `\nTo authorize, open ${info.verificationUri} in a browser and enter this code:\n\n` +
        `    ${info.userCode}\n\n` +
        "Waiting for approval...\n",
    );
  });
  process.stdout.write(
    `\nLogged in to Codex${accountId ? ` (account ${accountId})` : ""}.\n` +
      `Credential stored at ${codexAuthPath(dataDir)}.\n`,
  );
}

// Delete the stored Codex credential. Idempotent: a logout with nothing stored is not an error.
export async function runLogout(): Promise<void> {
  const { dataDir } = resolvePaths(process.env);
  const { removed } = await codexLogout(dataDir);
  process.stdout.write(removed ? "Logged out of Codex.\n" : "No Codex credential was stored.\n");
}

// The non-secret auth status: the provider and whether a credential is present (and its account id),
// never the token values.
export function runWhoami(): void {
  const { dataDir } = resolvePaths(process.env);
  const status = codexAuthStatus(dataDir);
  process.stdout.write(
    status.configured
      ? `logged in: ${status.provider}${status.accountId ? ` (account ${status.accountId})` : ""}\n`
      : `not logged in (${status.provider}). Run \`tuitor login\` to authenticate.\n`,
  );
}

// The check before a lesson: does the tutor's provider resolve? The tutor process reads the same settings,
// so a learner with no setup reads how to make one here, before any screen opens. Prints
// readProviderConfig's message to stderr and returns false when it does not; the caller exits with 1.
export function tutorConfiguredOrReport(env: Record<string, string | undefined>): boolean {
  const { dataDir } = resolvePaths(env);
  try {
    readProviderConfig({ ...env, TUITOR_DATA_DIR: dataDir });
    return true;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return false;
  }
}

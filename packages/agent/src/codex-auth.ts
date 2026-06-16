import { homedir } from "node:os";
import { join } from "node:path";
import {
  loginOpenAICodexDeviceCode,
  type OAuthCredentials,
  type OAuthDeviceCodeInfo,
  refreshOpenAICodexToken,
} from "@earendil-works/pi-ai/oauth";
import {
  type AuthStatus,
  AuthStorage,
  FileAuthStorageBackend,
  type OAuthCredential,
} from "@earendil-works/pi-coding-agent";
import { CODEX_PROVIDER } from "./config";

// The Codex OAuth seam (ADR-0017 local-first): everything that touches the persisted ChatGPT
// credential lives here, so pi.ts and the CLI share one source of truth for the file path, the
// credential shape, and the device flow. The token never leaves the machine except as the provider
// call pi makes; this module only reads/writes the user's own auth file under the daemon data dir.

// Where the Codex OAuth credential is persisted: <dataDir>/auth.json, mode 0600 (FileAuthStorageBackend
// enforces 0700 dir + 0600 file). One stable path so login writes it, the tutor loop reads it, and
// logout deletes it — the same file pi's AuthStorage refreshes in place when the token expires.
export function codexAuthPath(dataDir: string): string {
  return join(dataDir, "auth.json");
}

// A persistent AuthStorage over the login-written auth.json. The Codex provider reads its OAuth token
// from this at call time and pi's locked refresh handles expiry — no key is ever held in memory by us.
export function codexAuthStorage(dataDir: string): AuthStorage {
  return AuthStorage.fromStorage(new FileAuthStorageBackend(codexAuthPath(dataDir)));
}

// The device-code flow as an injectable function: production passes pi's real
// loginOpenAICodexDeviceCode (a browser approval), tests pass a fake that returns a credential
// immediately. The persistence + reporting logic around it is then testable with zero network.
export type DeviceCodeLogin = (options: {
  onDeviceCode: (info: OAuthDeviceCodeInfo) => void;
  signal?: AbortSignal;
}) => Promise<OAuthCredentials>;

// The production device-flow injection: pi's Codex device-code login against the public Codex client.
export const piDeviceCodeLogin: DeviceCodeLogin = loginOpenAICodexDeviceCode;

// Run the Codex device-code login and persist the resulting credential to <dataDir>/auth.json.
// `onDeviceCode` surfaces the verification URL + user code for the human to approve in a browser;
// `runLogin` polls to completion (inside the injected flow) and writes the credential pi will read.
// Returns the stored credential's account id so the caller can print a non-secret confirmation.
export async function runLogin(
  dataDir: string,
  onDeviceCode: (info: OAuthDeviceCodeInfo) => void,
  login: DeviceCodeLogin = piDeviceCodeLogin,
  signal?: AbortSignal,
): Promise<{ accountId: string | undefined }> {
  const credentials = await login({ onDeviceCode, signal });
  const storage = codexAuthStorage(dataDir);
  storage.set(CODEX_PROVIDER, { type: "oauth", ...credentials });
  return {
    accountId: typeof credentials.accountId === "string" ? credentials.accountId : undefined,
  };
}

// The default path to the Codex CLI's own credential file (~/.codex/auth.json). Overridable so a
// test points at a synthetic fixture instead of the real one.
export function defaultCodexHomeAuthPath(): string {
  return join(homedir(), ".codex", "auth.json");
}

// The shape of the Codex CLI's auth.json (the fields we map). Other fields (auth_mode, last_refresh,
// OPENAI_API_KEY) are ignored — only the OAuth tokens carry over.
type CodexHomeAuth = {
  tokens?: {
    access_token?: unknown;
    refresh_token?: unknown;
    account_id?: unknown;
  };
};

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Codex auth import: ${field} is missing or empty in the source auth.json.`);
  }
  return value;
}

// Map the Codex CLI's tokens onto pi's OAuth credential shape. pi's refresh uses the same public
// Codex client id, so the imported refresh_token stays valid. `expires` is set to 0 (already expired)
// so pi refreshes on the first call rather than trusting a possibly-stale imported access token —
// the refresh produces a fresh access token and a JWT-derived accountId. The mapped accountId is kept
// for consistency with what a fresh login would store.
export function mapCodexHomeCredential(raw: unknown): OAuthCredential {
  const auth = raw as CodexHomeAuth;
  const tokens = auth?.tokens;
  if (!tokens || typeof tokens !== "object") {
    throw new Error("Codex auth import: source auth.json has no `tokens` object.");
  }
  return {
    type: "oauth",
    access: requireString(tokens.access_token, "tokens.access_token"),
    refresh: requireString(tokens.refresh_token, "tokens.refresh_token"),
    accountId: requireString(tokens.account_id, "tokens.account_id"),
    expires: 0,
  };
}

// Import the Codex CLI's credential into the persistent auth.json. Reads the source file, maps its
// tokens to pi's shape, and writes the credential the tutor loop reads. Returns the imported account
// id for a non-secret confirmation. Fails loud if the source file is absent or missing tokens —
// never silently writes a partial credential.
export async function importFromCodexHome(
  dataDir: string,
  sourcePath: string = defaultCodexHomeAuthPath(),
): Promise<{ accountId: string }> {
  const file = Bun.file(sourcePath);
  if (!(await file.exists())) {
    throw new Error(
      `Codex auth import: no file at ${sourcePath}. Run \`codex login\` first, or use \`tuitor login\`.`,
    );
  }
  const credential = mapCodexHomeCredential(await file.json());
  codexAuthStorage(dataDir).set(CODEX_PROVIDER, credential);
  return { accountId: credential.accountId as string };
}

// Delete the stored Codex credential (logout). A no-op when none is present — idempotent so the CLI
// never errors on a double logout.
export function logout(dataDir: string): { removed: boolean } {
  const storage = codexAuthStorage(dataDir);
  const had = storage.has(CODEX_PROVIDER);
  storage.remove(CODEX_PROVIDER);
  return { removed: had };
}

// The non-secret auth status for `tuitor whoami`: whether a Codex credential is stored and, if so,
// its account id — never the token values. Reads through pi's getAuthStatus (which exposes presence
// without refreshing or revealing the token).
export type CodexAuthStatus = {
  provider: string;
  configured: boolean;
  accountId?: string;
  status: AuthStatus;
};

export function authStatus(dataDir: string): CodexAuthStatus {
  const storage = codexAuthStorage(dataDir);
  const status = storage.getAuthStatus(CODEX_PROVIDER);
  const credential = storage.get(CODEX_PROVIDER);
  const accountId =
    credential?.type === "oauth" && typeof credential.accountId === "string"
      ? credential.accountId
      : undefined;
  return { provider: CODEX_PROVIDER, configured: status.configured, accountId, status };
}

// A LIVE validity check for the stored Codex credential (`tuitor doctor`, the live-session pre-flight).
// Presence is NOT validity: an imported or aged credential can carry a dead/rotated OAuth refresh token,
// which `authStatus` cannot see — it only surfaces as a failed model call mid-lesson (the swallowed-error
// "tutor is thinking forever" regression). So when the stored access token has EXPIRED we make pi's REAL
// refresh call — the exact one the tutor loop makes — and fail loud with the fix instead of "good to go"
// over a credential that will fail. That refresh ROTATES the token, so the new credential is PERSISTED in
// place (the old refresh token is now spent). CRUCIALLY we DO NOT refresh when the access token is still
// valid: a refresh consumes the one-use refresh token, so refreshing on EVERY doctor/pre-flight run (doctor,
// then `learn` seconds later, then doctor again) churns rotations and can race a token to death. Checking the
// stored `expires` first makes the check idempotent while the access token is live, and only rotates when a
// refresh is genuinely needed. No token value is ever returned or logged — only ok + a short, non-secret detail.
export async function verifyCodexCredential(
  dataDir: string,
): Promise<{ ok: boolean; detail: string }> {
  const storage = codexAuthStorage(dataDir);
  const credential = storage.get(CODEX_PROVIDER);
  if (credential?.type !== "oauth") {
    return { ok: false, detail: "no Codex credential stored" };
  }
  // The access token is still valid (more than a minute of life left) — no refresh needed, so do not rotate.
  if (typeof credential.expires === "number" && credential.expires > Date.now() + 60_000) {
    return { ok: true, detail: "OAuth token valid" };
  }
  try {
    const refreshed = await refreshOpenAICodexToken(credential.refresh);
    storage.set(CODEX_PROVIDER, { type: "oauth", ...refreshed });
    return { ok: true, detail: "OAuth token refreshed" };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

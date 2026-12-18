import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AuthInteraction, OAuthCredential } from "@earendil-works/pi-ai";
import { ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { CODEX_PROVIDER } from "./config";

// The Codex OAuth seam (ADR-0017 local-first): everything that touches the persisted ChatGPT
// credential lives here, so model.ts and the CLI share one source of truth for the file path, the
// runtime over it, and the device flow. The token never leaves the machine except as the provider
// call pi makes; this module only reads/writes the user's own auth file under the daemon data dir.

// Where the Codex OAuth credential is persisted: <dataDir>/auth.json, mode 0600 (pi's file store
// writes it 0600 under a lock). One stable path so login writes it, the tutor loop reads it, and
// logout deletes it — the same file pi refreshes in place when the access token nears expiry.
export function codexAuthPath(dataDir: string): string {
  return join(dataDir, "auth.json");
}

// pi's model runtime over the login-written auth.json: it resolves the Codex model, holds the OAuth
// credential, and refreshes it under a file lock when fewer than five minutes of validity remain — no
// key is ever held in memory by us. `modelsPath: null` keeps TUItor off any models.json (in particular
// the learner's own ~/.pi/agent one); the catalog is pi's built-in one, and the runtime fetches no
// remote catalog (allowModelNetwork defaults to false).
export function codexModelRuntime(dataDir: string): Promise<ModelRuntime> {
  return ModelRuntime.create({ authPath: codexAuthPath(dataDir), modelsPath: null });
}

// What the device-code flow surfaces for the human to approve in a browser.
export type DeviceCode = { userCode: string; verificationUri: string };

// The interaction pi's Codex login drives. Its first question picks the login method: we answer the
// headless device-code flow (TUItor runs in a terminal, often over ssh, so no local browser callback).
// The device code is forwarded to the caller; any other question fails loud rather than hanging on a
// prompt nobody can answer.
function deviceCodeInteraction(
  onDeviceCode: (code: DeviceCode) => void,
  signal?: AbortSignal,
): AuthInteraction {
  return {
    signal,
    async prompt(prompt) {
      if (prompt.type === "select" && prompt.options.some((o) => o.id === "device_code")) {
        return "device_code";
      }
      throw new Error(`Codex login asked an unexpected question: ${prompt.message}`);
    },
    notify(event) {
      if (event.type === "device_code") {
        onDeviceCode({ userCode: event.userCode, verificationUri: event.verificationUri });
      }
    },
  };
}

// Run the Codex device-code login; pi persists the resulting credential to <dataDir>/auth.json.
// `onDeviceCode` surfaces the verification URL + user code; the flow polls to completion inside pi.
// The runtime is injectable so a test registers a fake Codex provider and exercises the real
// persistence path with zero network. Returns the stored account id for a non-secret confirmation.
export async function runLogin(
  dataDir: string,
  onDeviceCode: (code: DeviceCode) => void,
  runtime?: ModelRuntime,
  signal?: AbortSignal,
): Promise<{ accountId: string | undefined }> {
  const rt = runtime ?? (await codexModelRuntime(dataDir));
  const credential = await rt.login(
    CODEX_PROVIDER,
    "oauth",
    deviceCodeInteraction(onDeviceCode, signal),
  );
  return {
    accountId:
      credential.type === "oauth" && typeof credential.accountId === "string"
        ? credential.accountId
        : undefined,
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
//
// pi 1.10 exposes no public way to store a credential that did not come from its own login flow, so
// this one key is merged into auth.json directly, in pi's format (provider id → credential), with the
// same modes pi uses on creation (0700 dir, 0600 file). It takes no lock: import is a one-shot command
// that replaces the credential, and the only other writer is pi's refresh inside a running tutor.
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
  const path = codexAuthPath(dataDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const stored = existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : {};
  writeFileSync(path, JSON.stringify({ ...stored, [CODEX_PROVIDER]: credential }, null, 2), {
    encoding: "utf-8",
    mode: 0o600,
  });
  return { accountId: credential.accountId as string };
}

// Delete the stored Codex credential (logout). A no-op when none is present — idempotent so the CLI
// never errors on a double logout.
export async function logout(dataDir: string): Promise<{ removed: boolean }> {
  const had = authStatus(dataDir).configured;
  if (had) await (await codexModelRuntime(dataDir)).logout(CODEX_PROVIDER);
  return { removed: had };
}

// The non-secret auth status for `tuitor whoami`, `tuitor doctor` and provider auto-detection: whether
// a Codex credential is stored and, if so, its account id — never the token values. A synchronous file
// read (no refresh, no runtime), so config resolution can call it at startup.
export type CodexAuthStatus = {
  provider: string;
  configured: boolean;
  accountId?: string;
};

export function authStatus(dataDir: string): CodexAuthStatus {
  const credential = readStoredCredential(CODEX_PROVIDER, codexAuthPath(dataDir));
  const accountId =
    credential?.type === "oauth" && typeof credential.accountId === "string"
      ? credential.accountId
      : undefined;
  return { provider: CODEX_PROVIDER, configured: credential !== undefined, accountId };
}

// A LIVE validity check for the stored Codex credential (`tuitor doctor`, the live-session pre-flight).
// Presence is NOT validity: an aged credential can carry a dead/rotated OAuth refresh token, which
// `authStatus` cannot see — it only surfaces as a failed model call mid-lesson. So we resolve auth the
// way the tutor loop does: pi refreshes ONLY when fewer than five minutes of access-token validity
// remain (a refresh spends the one-use refresh token, so refreshing on every doctor run would churn
// rotations), persists the rotated credential under its lock, and throws when the refresh is refused.
// No token value is ever returned or logged — only ok + a short, non-secret detail.
export async function verifyCodexCredential(
  dataDir: string,
  runtime?: ModelRuntime,
): Promise<{ ok: boolean; detail: string }> {
  const before = readStoredCredential(CODEX_PROVIDER, codexAuthPath(dataDir));
  if (before?.type !== "oauth") {
    return { ok: false, detail: "no Codex credential stored" };
  }
  try {
    const rt = runtime ?? (await codexModelRuntime(dataDir));
    const auth = await rt.getAuth(CODEX_PROVIDER);
    if (!auth) return { ok: false, detail: "the Codex credential did not resolve" };
    const after = readStoredCredential(CODEX_PROVIDER, codexAuthPath(dataDir));
    const refreshed = after?.type === "oauth" && after.expires !== before.expires;
    return { ok: true, detail: refreshed ? "OAuth token refreshed" : "OAuth token valid" };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

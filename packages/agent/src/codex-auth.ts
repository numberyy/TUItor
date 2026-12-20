import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthInteraction, Credential } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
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

// pi takes about 0.4 s to load, so only the code that calls a model or changes the sign-in loads it.
export const loadPi = () => import("@earendil-works/pi-coding-agent");

// pi's model runtime over the login-written auth.json: it resolves the Codex model, holds the OAuth
// credential, and refreshes it under a file lock when fewer than five minutes of validity remain — no
// key is ever held in memory by us. `modelsPath: null` keeps TUItor off any models.json (in particular
// the learner's own ~/.pi/agent one); the catalog is pi's built-in one, and the runtime fetches no
// remote catalog (allowModelNetwork defaults to false).
export async function codexModelRuntime(dataDir: string): Promise<ModelRuntime> {
  const { ModelRuntime } = await loadPi();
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

// Delete the stored Codex credential (logout). A no-op when none is present — idempotent so the CLI
// never errors on a double logout.
export async function logout(dataDir: string): Promise<{ removed: boolean }> {
  const had = authStatus(dataDir).configured;
  if (had) await (await codexModelRuntime(dataDir)).logout(CODEX_PROVIDER);
  return { removed: had };
}

// The stored Codex credential, read as pi reads it: a byte-order mark is skipped, and a file that cannot
// be read is the same as no sign-in.
function storedCredential(dataDir: string): Credential | undefined {
  try {
    const text = readFileSync(codexAuthPath(dataDir), "utf-8").replace(/^\uFEFF/, "");
    return JSON.parse(text)[CODEX_PROVIDER];
  } catch {
    return undefined;
  }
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
  const credential = storedCredential(dataDir);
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
  const before = storedCredential(dataDir);
  if (before?.type !== "oauth") {
    return { ok: false, detail: "no Codex credential stored" };
  }
  try {
    const rt = runtime ?? (await codexModelRuntime(dataDir));
    const auth = await rt.getAuth(CODEX_PROVIDER);
    if (!auth) return { ok: false, detail: "the Codex credential did not resolve" };
    const after = storedCredential(dataDir);
    const refreshed = after?.type === "oauth" && after.expires !== before.expires;
    return { ok: true, detail: refreshed ? "OAuth token refreshed" : "OAuth token valid" };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

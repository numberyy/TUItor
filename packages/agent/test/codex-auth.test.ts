import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_PROVIDER,
  codexAuthPath,
  codexAuthStatus,
  codexAuthStorage,
  codexLogout,
  type DeviceCodeLogin,
  importFromCodexHome,
  mapCodexHomeCredential,
  runCodexLogin,
} from "../src/index";

// The Codex OAuth seam tests (local-first): every credential read/write goes through a temp dir and
// a SYNTHETIC fixture — never the real ~/.codex, never a network call. The device-code browser flow
// is injected as a fake that returns a credential immediately, so the persistence + status logic is
// exercised without a browser or the OpenAI endpoints.

let dir: string;

// A synthetic ~/.codex/auth.json shaped exactly like the real Codex CLI's (auth_mode, null
// OPENAI_API_KEY, tokens{ id_token, access_token, refresh_token, account_id }, last_refresh). The
// token strings are obvious fakes — no real secret ever appears in a test.
const FAKE_CODEX_HOME = {
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: {
    id_token: "fake.id.token",
    access_token: "fake-access-token",
    refresh_token: "fake-refresh-token",
    account_id: "acct_fake_123",
  },
  last_refresh: "2026-06-13T00:00:00Z",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-codex-auth-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeFakeCodexHome(): string {
  const path = join(dir, "fake-codex-auth.json");
  writeFileSync(path, JSON.stringify(FAKE_CODEX_HOME), "utf-8");
  return path;
}

describe("mapCodexHomeCredential — Codex CLI tokens map to pi's OAuth shape", () => {
  test("the tokens.* fields land on pi's credential fields; expires is 0 (refresh on first use)", () => {
    const cred = mapCodexHomeCredential(FAKE_CODEX_HOME);
    expect(cred).toEqual({
      type: "oauth",
      access: "fake-access-token",
      refresh: "fake-refresh-token",
      accountId: "acct_fake_123",
      expires: 0,
    });
  });

  test("a missing tokens object fails loud, never writes a partial credential", () => {
    expect(() => mapCodexHomeCredential({ auth_mode: "chatgpt" })).toThrow(/no `tokens` object/);
  });

  test("a missing refresh_token fails loud, naming the field", () => {
    expect(() =>
      mapCodexHomeCredential({ tokens: { access_token: "a", account_id: "x" } }),
    ).toThrow(/tokens\.refresh_token/);
  });
});

describe("importFromCodexHome — round-trips through FileAuthStorageBackend", () => {
  test("imports the synthetic fixture and the persisted auth.json holds pi's credential", async () => {
    const source = writeFakeCodexHome();
    const { accountId } = await importFromCodexHome(dir, source);
    expect(accountId).toBe("acct_fake_123");

    // The credential is on disk at the stable path, in pi's exact stored shape.
    const onDisk = JSON.parse(readFileSync(codexAuthPath(dir), "utf-8"));
    expect(onDisk[CODEX_PROVIDER]).toEqual({
      type: "oauth",
      access: "fake-access-token",
      refresh: "fake-refresh-token",
      accountId: "acct_fake_123",
      expires: 0,
    });

    // A fresh AuthStorage over the same file reads it back (pi will refresh on first call).
    const storage = codexAuthStorage(dir);
    expect(storage.has(CODEX_PROVIDER)).toBe(true);
  });

  test("the persisted auth.json is written mode 0600 (local-first secret hygiene)", async () => {
    await importFromCodexHome(dir, writeFakeCodexHome());
    const mode = statSync(codexAuthPath(dir)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("a missing source file fails loud, never silently writes nothing", async () => {
    await expect(importFromCodexHome(dir, join(dir, "does-not-exist.json"))).rejects.toThrow(
      /no file at/,
    );
  });
});

describe("runCodexLogin — device-flow persistence with an injected fake flow", () => {
  test("persists the credential the injected flow returns and surfaces the device code", async () => {
    // The fake device flow returns a credential immediately (no browser, no network) and lets us
    // assert the verification URL + user code were surfaced for the human to approve.
    let surfaced: { userCode: string; verificationUri: string } | undefined;
    const fakeLogin: DeviceCodeLogin = async ({ onDeviceCode }) => {
      onDeviceCode({
        userCode: "WXYZ-1234",
        verificationUri: "https://auth.openai.com/codex/device",
        intervalSeconds: 5,
        expiresInSeconds: 900,
      });
      return {
        access: "logged-in-access",
        refresh: "logged-in-refresh",
        accountId: "acct_login_456",
        expires: Date.now() + 3600_000,
      };
    };

    const { accountId } = await runCodexLogin(
      dir,
      (info) => {
        surfaced = { userCode: info.userCode, verificationUri: info.verificationUri };
      },
      fakeLogin,
    );

    expect(accountId).toBe("acct_login_456");
    expect(surfaced).toBeDefined();
    expect(surfaced?.userCode).toBe("WXYZ-1234");
    expect(surfaced?.verificationUri).toBe("https://auth.openai.com/codex/device");

    const onDisk = JSON.parse(readFileSync(codexAuthPath(dir), "utf-8"));
    expect(onDisk[CODEX_PROVIDER].type).toBe("oauth");
    expect(onDisk[CODEX_PROVIDER].access).toBe("logged-in-access");
    expect(onDisk[CODEX_PROVIDER].refresh).toBe("logged-in-refresh");
  });

  test("a flow that throws (e.g. cancelled) never writes a credential", async () => {
    const failing: DeviceCodeLogin = async () => {
      throw new Error("Login cancelled");
    };
    await expect(runCodexLogin(dir, () => {}, failing)).rejects.toThrow(/cancelled/);
    expect(codexAuthStatus(dir).configured).toBe(false);
  });
});

describe("codexAuthStatus / codexLogout — presence reflected, tokens never exposed", () => {
  test("status is unconfigured before login, configured (with account id) after import", async () => {
    expect(codexAuthStatus(dir)).toMatchObject({ provider: CODEX_PROVIDER, configured: false });

    await importFromCodexHome(dir, writeFakeCodexHome());
    const status = codexAuthStatus(dir);
    expect(status.configured).toBe(true);
    expect(status.accountId).toBe("acct_fake_123");
    // The status object exposes no token value.
    expect(JSON.stringify(status)).not.toContain("fake-access-token");
    expect(JSON.stringify(status)).not.toContain("fake-refresh-token");
  });

  test("logout removes the credential; a second logout is a no-op (idempotent)", async () => {
    await importFromCodexHome(dir, writeFakeCodexHome());
    expect(codexLogout(dir)).toEqual({ removed: true });
    expect(codexAuthStatus(dir).configured).toBe(false);
    expect(codexLogout(dir)).toEqual({ removed: false });
  });
});

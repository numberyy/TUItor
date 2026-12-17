import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthCredential, Provider, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import {
  CODEX_PROVIDER,
  codexAuthPath,
  codexAuthStatus,
  codexLogout,
  codexModelRuntime,
  importFromCodexHome,
  mapCodexHomeCredential,
  runCodexLogin,
  verifyCodexCredential,
} from "../src/index";

// The Codex OAuth seam tests (local-first): every credential read/write goes through a temp dir and
// a SYNTHETIC fixture — never the real ~/.codex, never a network call. pi's real model runtime runs
// over the temp auth.json with its built-in Codex provider swapped for a fake whose login returns a
// credential immediately and whose refresh is counted, so the persistence, status and refresh
// logic is exercised without a browser or the OpenAI endpoints.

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

// pi's runtime over the temp auth.json with a fake Codex provider: `login` is the injected flow, and
// every refresh is counted (and fails when `refreshFails` is set). It serves no models.
async function fakeCodexRuntime(opts: {
  login?: (interaction: ProviderAuthInteraction) => Promise<OAuthCredential>;
  refreshFails?: boolean;
}) {
  const refreshes: string[] = [];
  const fake: Provider = {
    id: CODEX_PROVIDER,
    name: "fake codex",
    auth: {
      oauth: {
        name: "fake codex",
        login: opts.login ?? (async () => Promise.reject(new Error("no login in this test"))),
        async refresh(credential) {
          refreshes.push(credential.refresh);
          if (opts.refreshFails) throw new Error("refresh_token_reused");
          return { ...credential, access: "refreshed-access", expires: Date.now() + 3600_000 };
        },
        toAuth: async (credential) => ({ apiKey: credential.access }),
      },
    },
    getModels: () => [],
    stream: () => {
      throw new Error("no model calls in auth tests");
    },
    streamSimple: () => {
      throw new Error("no model calls in auth tests");
    },
  };
  const runtime = await codexModelRuntime(dir);
  runtime.registerNativeProvider(fake);
  return { runtime, refreshes };
}

function storeCredential(credential: OAuthCredential): void {
  writeFileSync(codexAuthPath(dir), JSON.stringify({ [CODEX_PROVIDER]: credential }), {
    mode: 0o600,
  });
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

describe("importFromCodexHome — writes pi's stored credential shape", () => {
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

    // pi's status read sees it (pi will refresh on first call).
    expect(codexAuthStatus(dir).configured).toBe(true);
  });

  test("an import keeps the other providers already stored in auth.json", async () => {
    writeFileSync(codexAuthPath(dir), JSON.stringify({ other: { type: "api_key", key: "k" } }));
    await importFromCodexHome(dir, writeFakeCodexHome());
    const onDisk = JSON.parse(readFileSync(codexAuthPath(dir), "utf-8"));
    expect(onDisk.other).toEqual({ type: "api_key", key: "k" });
    expect(onDisk[CODEX_PROVIDER].refresh).toBe("fake-refresh-token");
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
    const { runtime } = await fakeCodexRuntime({
      async login(interaction) {
        interaction.notify({
          type: "device_code",
          userCode: "WXYZ-1234",
          verificationUri: "https://auth.openai.com/codex/device",
        });
        return {
          type: "oauth",
          access: "logged-in-access",
          refresh: "logged-in-refresh",
          accountId: "acct_login_456",
          expires: Date.now() + 3600_000,
        };
      },
    });

    const { accountId } = await runCodexLogin(
      dir,
      (code) => {
        surfaced = code;
      },
      runtime,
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
    const { runtime } = await fakeCodexRuntime({
      login: async () => {
        throw new Error("Login cancelled");
      },
    });
    await expect(runCodexLogin(dir, () => {}, runtime)).rejects.toThrow(/cancelled/);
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
    expect(await codexLogout(dir)).toEqual({ removed: true });
    expect(codexAuthStatus(dir).configured).toBe(false);
    expect(await codexLogout(dir)).toEqual({ removed: false });
  });
});

describe("verifyCodexCredential — refreshes only when the access token is about to expire", () => {
  test("a token with an hour left is NOT refreshed and auth.json is left byte-identical", async () => {
    storeCredential({
      type: "oauth",
      access: "live",
      refresh: "one-use",
      expires: Date.now() + 3600_000,
    });
    const before = readFileSync(codexAuthPath(dir), "utf-8");
    const { runtime, refreshes } = await fakeCodexRuntime({});
    expect(await verifyCodexCredential(dir, runtime)).toEqual({
      ok: true,
      detail: "OAuth token valid",
    });
    expect(refreshes).toEqual([]);
    expect(readFileSync(codexAuthPath(dir), "utf-8")).toBe(before);
  });

  test("an expired token is refreshed once and the rotated credential is persisted", async () => {
    storeCredential({ type: "oauth", access: "dead", refresh: "one-use", expires: 0 });
    const { runtime, refreshes } = await fakeCodexRuntime({});
    expect(await verifyCodexCredential(dir, runtime)).toEqual({
      ok: true,
      detail: "OAuth token refreshed",
    });
    expect(refreshes).toEqual(["one-use"]);
    const onDisk = JSON.parse(readFileSync(codexAuthPath(dir), "utf-8"));
    expect(onDisk[CODEX_PROVIDER].access).toBe("refreshed-access");
  });

  test("a refused refresh fails loud with the reason, never 'good to go'", async () => {
    storeCredential({ type: "oauth", access: "dead", refresh: "spent", expires: 0 });
    const { runtime } = await fakeCodexRuntime({ refreshFails: true });
    const result = await verifyCodexCredential(dir, runtime);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("refresh_token_reused");
  });

  test("no stored credential is reported without building a runtime", async () => {
    expect(await verifyCodexCredential(dir)).toEqual({
      ok: false,
      detail: "no Codex credential stored",
    });
  });
});

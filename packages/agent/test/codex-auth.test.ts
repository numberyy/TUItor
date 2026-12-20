import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthCredential, Provider, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import {
  CODEX_PROVIDER,
  codexAuthPath,
  codexAuthStatus,
  codexModelRuntime,
  runCodexLogin,
  verifyCodexCredential,
} from "../src/index";

// The Codex OAuth seam tests (local-first): every credential read/write goes through a temp dir and
// a SYNTHETIC fixture — never the real ~/.codex, never a network call. pi's real model runtime runs
// over the temp auth.json with its built-in Codex provider swapped for a fake whose login returns a
// credential immediately and whose refresh is counted, so a cancelled login and the refresh logic
// are exercised without a browser or the OpenAI endpoints.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-codex-auth-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// pi's runtime over the temp auth.json with a fake Codex provider: `login` is the injected flow, and
// every refresh is counted. It serves no models.
async function fakeCodexRuntime(opts: {
  login?: (interaction: ProviderAuthInteraction) => Promise<OAuthCredential>;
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

describe("runCodexLogin — with an injected fake flow", () => {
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
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_PROVIDER, codexModelRuntime } from "@tuitor/agent";
import {
  type AuthIO,
  formatWhoami,
  runLogin,
  runLoginFromCodex,
  runLogout,
  runWhoami,
  tutorConfiguredOrReport,
} from "../src/auth";

// The CLI Codex-auth command tests: the persistence + output logic, driven with pi's runtime whose
// Codex provider is swapped for a fake that returns a credential immediately, and a captured IO sink. TUITOR_DATA_DIR points
// the daemon path resolver at a throwaway dir, so the stored auth.json never escapes the test. No
// browser, no network, no real ~/.codex.

let dir: string;
let env: Record<string, string | undefined>;
let out: string[];
let err: string[];
let io: AuthIO;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-cli-auth-"));
  env = { TUITOR_DATA_DIR: dir };
  out = [];
  err = [];
  io = { out: (s) => out.push(s), err: (s) => err.push(s) };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const FAKE_CODEX_HOME = {
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: {
    id_token: "fake.id.token",
    access_token: "fake-access-token",
    refresh_token: "fake-refresh-token",
    account_id: "acct_fake_789",
  },
  last_refresh: "2026-06-13T00:00:00Z",
};

function writeFakeCodexHome(): string {
  const path = join(dir, "fake-codex-auth.json");
  writeFileSync(path, JSON.stringify(FAKE_CODEX_HOME), "utf-8");
  return path;
}

describe("tuitor login — device-code flow with injected fake login", () => {
  test("prints the verification URL + user code, then a success line; persists the credential", async () => {
    const runtime = await codexModelRuntime(dir);
    const fakeCodex: Parameters<typeof runtime.registerNativeProvider>[0] = {
      id: CODEX_PROVIDER,
      name: "fake codex",
      auth: {
        oauth: {
          name: "fake codex",
          async login(interaction) {
            interaction.notify({
              type: "device_code",
              userCode: "ABCD-9999",
              verificationUri: "https://auth.openai.com/codex/device",
            });
            return {
              type: "oauth",
              access: "cli-access",
              refresh: "cli-refresh",
              accountId: "acct_cli_001",
              expires: Date.now() + 3600_000,
            };
          },
          refresh: async (credential) => credential,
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
    runtime.registerNativeProvider(fakeCodex);

    await runLogin(env, io, runtime);
    const text = out.join("");
    expect(text).toContain("https://auth.openai.com/codex/device");
    expect(text).toContain("ABCD-9999");
    expect(text).toContain("Logged in to Codex");
    expect(text).toContain("acct_cli_001");
    // The stored auth.json holds the credential; the token never appears in stdout.
    const onDisk = JSON.parse(readFileSync(join(dir, "auth.json"), "utf-8"));
    expect(onDisk["openai-codex"].access).toBe("cli-access");
    expect(text).not.toContain("cli-access");
    expect(text).not.toContain("cli-refresh");
  });
});

describe("tuitor login --from-codex — import path", () => {
  test("imports the synthetic fixture and prints a non-secret confirmation", async () => {
    await runLoginFromCodex(env, io, writeFakeCodexHome());
    const text = out.join("");
    expect(text).toContain("Imported Codex credential");
    expect(text).toContain("acct_fake_789");
    expect(text).not.toContain("fake-access-token");
    expect(text).not.toContain("fake-refresh-token");
    const onDisk = JSON.parse(readFileSync(join(dir, "auth.json"), "utf-8"));
    expect(onDisk["openai-codex"].refresh).toBe("fake-refresh-token");
  });

  test("a missing source file fails loud", async () => {
    await expect(runLoginFromCodex(env, io, join(dir, "nope.json"))).rejects.toThrow(/no file at/);
  });
});

describe("tuitor whoami / logout — presence reflected, tokens never printed", () => {
  test("whoami is 'not logged in' before, 'logged in' after import", async () => {
    runWhoami(env, io);
    expect(out.join("")).toContain("not logged in");

    out.length = 0;
    await runLoginFromCodex(env, io, writeFakeCodexHome());
    out.length = 0;
    runWhoami(env, io);
    const text = out.join("");
    expect(text).toContain("logged in: openai-codex");
    expect(text).toContain("acct_fake_789");
    expect(text).not.toContain("fake-access-token");
  });

  test("logout removes the credential and is idempotent", async () => {
    await runLoginFromCodex(env, io, writeFakeCodexHome());
    out.length = 0;
    await runLogout(env, io);
    expect(out.join("")).toContain("Logged out of Codex");
    out.length = 0;
    await runLogout(env, io);
    expect(out.join("")).toContain("No Codex credential was stored");
  });
});

describe("tutorConfiguredOrReport — live-session pre-flight (no silent hang)", () => {
  test("a never-configured learner reports the actionable message and returns false", () => {
    // No Codex credential, no key — the pre-flight must FAIL LOUD before the alt-screen, returning
    // false (the caller exits 1) with the setup message on stderr, never an infinite "thinking" frame.
    const ok = tutorConfiguredOrReport(env, io);
    expect(ok).toBe(false);
    const text = err.join("");
    expect(text).toContain("no tutor provider configured");
    expect(text).toContain("tuitor login");
    expect(out.join("")).toBe("");
  });

  test("a logged-in Codex learner resolves (the data dir auto-detect fires) — returns true", async () => {
    await runLoginFromCodex(env, io, writeFakeCodexHome());
    out.length = 0;
    err.length = 0;
    const ok = tutorConfiguredOrReport(env, io);
    expect(ok).toBe(true);
    expect(err.join("")).toBe("");
  });

  test("an ANTHROPIC_API_KEY resolves the tutor and returns true", () => {
    const ok = tutorConfiguredOrReport({ ...env, ANTHROPIC_API_KEY: "sk-test" }, io);
    expect(ok).toBe(true);
    expect(err.join("")).toBe("");
  });
});

describe("formatWhoami — pure formatting", () => {
  test("unconfigured names the provider and the login command", () => {
    const s = formatWhoami({ provider: "openai-codex", configured: false });
    expect(s).toContain("not logged in (openai-codex)");
    expect(s).toContain("tuitor login");
  });

  test("configured shows provider + account id, never a token", () => {
    const s = formatWhoami({
      provider: "openai-codex",
      configured: true,
      accountId: "acct_xyz",
    });
    expect(s).toBe("logged in: openai-codex (account acct_xyz)");
  });
});

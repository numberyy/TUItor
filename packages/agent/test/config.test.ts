import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  CODEX_PROVIDER,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CONTEXT_BUDGET,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  importFromCodexHome,
  judgeConfigured,
  readProviderConfig,
} from "../src/index";

// Provider/model config tests (roadmap v0.1; ADR-0011). The load-bearing behavior: a missing API
// key fails loud at *startup* (when config is read), not lazily at the first provider call, and
// the key is read from the environment and never stored. Env-only, token-free.

describe("the default models exist in pi's built-in catalog", () => {
  // A pi upgrade can drop a model id from its catalog; then the tutor cannot start at all. This
  // fails at test time instead of at the learner's first lesson.
  test("the default tutor models resolve for their providers", async () => {
    const catalog = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
    });
    expect(catalog.getModel(DEFAULT_PROVIDER, DEFAULT_MODEL)?.id).toBe(DEFAULT_MODEL);
    expect(catalog.getModel(CODEX_PROVIDER, DEFAULT_CODEX_MODEL)?.id).toBe(DEFAULT_CODEX_MODEL);
  });
});

describe("readProviderConfig — defaults and explicit config", () => {
  test("uses the documented default provider/model/budget when only the key is set", () => {
    const cfg = readProviderConfig({ ANTHROPIC_API_KEY: "sk-test" });
    expect(cfg.provider).toBe(DEFAULT_PROVIDER);
    expect(cfg.model).toBe(DEFAULT_MODEL);
    expect(cfg.contextBudget).toBe(DEFAULT_CONTEXT_BUDGET);
    expect(cfg.auth).toBe("apiKey");
    if (cfg.auth !== "apiKey") throw new Error("expected apiKey config");
    expect(cfg.apiKey).toBe("sk-test");
  });

  test("an explicit model and budget override the defaults", () => {
    const cfg = readProviderConfig({
      ANTHROPIC_API_KEY: "sk-test",
      TUITOR_AGENT_MODEL: "claude-opus-4-5",
      TUITOR_AGENT_CONTEXT_BUDGET: "42000",
    });
    expect(cfg.model).toBe("claude-opus-4-5");
    expect(cfg.contextBudget).toBe(42000);
  });
});

describe("readProviderConfig — loud failures at startup", () => {
  test("nothing configured fails loud with the actionable setup message", () => {
    // No explicit provider, no Codex credential, no key — auto-detect must throw a clear,
    // actionable error at config read (never a broken anthropic default that hangs mid-turn).
    expect(() => readProviderConfig({})).toThrow(/no tutor provider configured/);
    expect(() => readProviderConfig({})).toThrow(/tuitor login/);
    expect(() => readProviderConfig({})).toThrow(/ANTHROPIC_API_KEY/);
  });

  test("an EXPLICIT anthropic provider with a missing key fails loud, naming the exact env var", () => {
    // An explicit provider wins, so the loud resolveKey path still fires (key never stored).
    expect(() => readProviderConfig({ TUITOR_AGENT_PROVIDER: DEFAULT_PROVIDER })).toThrow(
      /ANTHROPIC_API_KEY/,
    );
  });

  test("an empty API key is treated as missing", () => {
    expect(() => readProviderConfig({ ANTHROPIC_API_KEY: "" })).toThrow(/no tutor provider/);
  });

  test("the explicit-provider key failure says the key is never stored (local-first honesty)", () => {
    let msg = "";
    try {
      readProviderConfig({ TUITOR_AGENT_PROVIDER: DEFAULT_PROVIDER });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("never");
    expect(msg).toContain("stored");
  });

  test("an unknown provider fails loud, listing the supported providers", () => {
    expect(() =>
      readProviderConfig({ TUITOR_AGENT_PROVIDER: "openai", OPENAI_API_KEY: "x" }),
    ).toThrow(/unknown provider/);
  });

  test("the config never carries the key into a stored field beyond apiKey", () => {
    // The returned object exposes apiKey only; there is no path that persists it. (The pi adapter
    // hands it to an in-memory credential store as a runtime key — see pi.ts modelRuntimeFor.)
    const cfg = readProviderConfig({ ANTHROPIC_API_KEY: "sk-secret" });
    expect(Object.keys(cfg).sort()).toEqual([
      "apiKey",
      "auth",
      "contextBudget",
      "model",
      "provider",
    ]);
  });
});

describe("readProviderConfig — Codex OAuth provider needs no API key", () => {
  test("selecting openai-codex resolves WITHOUT an ANTHROPIC_API_KEY and carries no secret", () => {
    // The load-bearing behavior: a codex deployment has no API key at all (auth is OAuth via the
    // login-written auth.json), so config read must not throw on the missing ANTHROPIC_API_KEY.
    const cfg = readProviderConfig({ TUITOR_AGENT_PROVIDER: CODEX_PROVIDER });
    expect(cfg.auth).toBe("oauth");
    expect(cfg.provider).toBe(CODEX_PROVIDER);
    expect(cfg.model).toBe(DEFAULT_CODEX_MODEL);
    expect(cfg.contextBudget).toBe(DEFAULT_CONTEXT_BUDGET);
    // The tutor loop defaults to medium reasoning effort — the visual-authoring task needs the
    // deliberation (low collapses to a reflexive prose box even when asked to graph it); tune via env.
    expect(cfg.reasoningEffort).toBe("medium");
    // The oauth shape carries no apiKey field — no secret lives in the config object.
    expect(Object.keys(cfg).sort()).toEqual([
      "auth",
      "contextBudget",
      "model",
      "provider",
      "reasoningEffort",
    ]);
    expect("apiKey" in cfg).toBe(false);
  });

  test("reasoning effort is overridable via env", () => {
    const cfg = readProviderConfig({
      TUITOR_AGENT_PROVIDER: CODEX_PROVIDER,
      TUITOR_AGENT_REASONING_EFFORT: "medium",
    });
    expect(cfg.reasoningEffort).toBe("medium");
  });

  test("an explicit codex model overrides the default; budget still applies", () => {
    const cfg = readProviderConfig({
      TUITOR_AGENT_PROVIDER: CODEX_PROVIDER,
      TUITOR_AGENT_MODEL: "gpt-6.2-astra",
      TUITOR_AGENT_CONTEXT_BUDGET: "99000",
    });
    expect(cfg.model).toBe("gpt-6.2-astra");
    expect(cfg.contextBudget).toBe(99000);
    expect(cfg.auth).toBe("oauth");
  });

  test("a codex-only deployment never reports the Anthropic judge as configured", () => {
    // judgeConfigured defaults the judge provider to TUITOR_AGENT_PROVIDER; codex has no key var, so
    // it returns false cleanly — nothing tries to spawn the Anthropic judge (review defers to learner).
    expect(judgeConfigured({ TUITOR_AGENT_PROVIDER: CODEX_PROVIDER })).toBe(false);
    // Anthropic with a key still reports configured.
    expect(judgeConfigured({ ANTHROPIC_API_KEY: "sk-test" })).toBe(true);
  });
});

// Provider auto-detect (v0.5 first-run robustness): with no explicit TUITOR_AGENT_PROVIDER, the child
// resolves the provider from the SHARED data dir instead of blindly defaulting to anthropic — the fix
// for the dogfood hang (a logged-in Codex learner who never exported the provider used to crash-loop
// the agent child). A real Codex credential is planted in a temp dir via importFromCodexHome (no
// network, no stub), so authStatus reads a genuine `configured:true`.
describe("readProviderConfig — provider auto-detect from the shared data dir", () => {
  let dir: string;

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
    dir = mkdtempSync(join(tmpdir(), "tuitor-config-autodetect-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function plantCodexCredential(): Promise<void> {
    const source = join(dir, "fake-codex-auth.json");
    writeFileSync(source, JSON.stringify(FAKE_CODEX_HOME), "utf-8");
    await importFromCodexHome(dir, source);
  }

  test("a stored Codex credential auto-selects openai-codex (no explicit provider, no key)", async () => {
    await plantCodexCredential();
    const cfg = readProviderConfig({ TUITOR_DATA_DIR: dir });
    expect(cfg.provider).toBe(CODEX_PROVIDER);
    expect(cfg.auth).toBe("oauth");
    expect("apiKey" in cfg).toBe(false);
  });

  test("an explicit provider WINS over a stored Codex credential (override)", async () => {
    await plantCodexCredential();
    // Even with a Codex credential present, an explicit anthropic provider takes the key path (and
    // here fails loud on the missing key — the explicit choice is honored, not silently overridden).
    expect(() =>
      readProviderConfig({ TUITOR_DATA_DIR: dir, TUITOR_AGENT_PROVIDER: DEFAULT_PROVIDER }),
    ).toThrow(/ANTHROPIC_API_KEY/);
    const cfg = readProviderConfig({
      TUITOR_DATA_DIR: dir,
      TUITOR_AGENT_PROVIDER: DEFAULT_PROVIDER,
      ANTHROPIC_API_KEY: "sk-test",
    });
    expect(cfg.provider).toBe(DEFAULT_PROVIDER);
  });

  test("no Codex credential but an ANTHROPIC_API_KEY auto-selects anthropic", () => {
    const cfg = readProviderConfig({ TUITOR_DATA_DIR: dir, ANTHROPIC_API_KEY: "sk-test" });
    expect(cfg.provider).toBe(DEFAULT_PROVIDER);
    expect(cfg.auth).toBe("apiKey");
  });

  test("neither a Codex credential nor a key throws the actionable setup error", () => {
    expect(() => readProviderConfig({ TUITOR_DATA_DIR: dir })).toThrow(
      /no tutor provider configured/,
    );
    expect(() => readProviderConfig({ TUITOR_DATA_DIR: dir })).toThrow(/tuitor login/);
  });

  test("a missing data dir never throws on the auth read — falls through to the key/error path", () => {
    // authStatus on a non-existent dir returns configured:false (never throws), so detection is safe:
    // with a key it lands on anthropic, without one it lands on the actionable error.
    expect(
      readProviderConfig({ TUITOR_DATA_DIR: join(dir, "nope"), ANTHROPIC_API_KEY: "sk-test" })
        .provider,
    ).toBe(DEFAULT_PROVIDER);
    expect(() => readProviderConfig({ TUITOR_DATA_DIR: join(dir, "nope") })).toThrow(
      /no tutor provider configured/,
    );
  });
});

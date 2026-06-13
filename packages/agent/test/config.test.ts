import { describe, expect, test } from "bun:test";
import {
  DEFAULT_CONTEXT_BUDGET,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  readProviderConfig,
} from "../src/index";

// Provider/model config tests (roadmap v0.1; ADR-0011). The load-bearing behavior: a missing API
// key fails loud at *startup* (when config is read), not lazily at the first provider call, and
// the key is read from the environment and never stored. Env-only, token-free.

describe("readProviderConfig — defaults and explicit config", () => {
  test("uses the documented default provider/model/budget when only the key is set", () => {
    const cfg = readProviderConfig({ ANTHROPIC_API_KEY: "sk-test" });
    expect(cfg.provider).toBe(DEFAULT_PROVIDER);
    expect(cfg.model).toBe(DEFAULT_MODEL);
    expect(cfg.contextBudget).toBe(DEFAULT_CONTEXT_BUDGET);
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
  test("a missing API key fails loud, naming the exact env var", () => {
    // No ANTHROPIC_API_KEY in the env — must throw at config read, not be deferred.
    expect(() => readProviderConfig({})).toThrow(/ANTHROPIC_API_KEY/);
  });

  test("an empty API key is treated as missing", () => {
    expect(() => readProviderConfig({ ANTHROPIC_API_KEY: "" })).toThrow(/ANTHROPIC_API_KEY/);
  });

  test("the failure message says the key is never stored (local-first honesty)", () => {
    let msg = "";
    try {
      readProviderConfig({});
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
    // hands it to an in-memory AuthStorage override — see pi.test.ts.)
    const cfg = readProviderConfig({ ANTHROPIC_API_KEY: "sk-secret" });
    expect(Object.keys(cfg).sort()).toEqual(["apiKey", "contextBudget", "model", "provider"]);
  });
});

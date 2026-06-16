import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CodexAuthStatus, importFromCodexHome } from "@tuitor/agent";
import { buildDoctorReport, type DoctorStatus, runDoctor } from "../src/doctor";

// `tuitor doctor` tests. buildDoctorReport is a PURE function of (env, status) — no process globals,
// no filesystem — so the terminal + tutor matrix is exercised directly. runDoctor is the thin command:
// it must NEVER throw on a missing provider (it REPORTS one), and it must never print a token.

const UNCONFIGURED: CodexAuthStatus = {
  provider: "openai-codex",
  configured: false,
  status: { configured: false },
};

const CONFIGURED: CodexAuthStatus = {
  provider: "openai-codex",
  configured: true,
  accountId: "acct_xyz",
  status: { configured: true, source: "stored" },
};

describe("buildDoctorReport — TERMINAL section", () => {
  test("truecolor on (COLORTERM=truecolor) reads yes", () => {
    const r = buildDoctorReport(
      { COLORTERM: "truecolor", TERM: "xterm-256color" },
      { provider: "anthropic", codex: UNCONFIGURED },
    );
    expect(r).toContain("truecolor: yes");
    expect(r).toContain("TERM: xterm-256color");
  });

  test("truecolor off names the COLORTERM value so the learner can see why", () => {
    const r = buildDoctorReport({}, { provider: "anthropic", codex: UNCONFIGURED });
    expect(r).toContain("truecolor: no (COLORTERM=unset)");
    expect(r).toContain("TERM: unset");
  });

  test("24bit is accepted as truecolor too", () => {
    const r = buildDoctorReport(
      { COLORTERM: "24bit" },
      { provider: "anthropic", codex: UNCONFIGURED },
    );
    expect(r).toContain("truecolor: yes");
  });

  test("a tmux multiplexer is reported; none when absent", () => {
    expect(
      buildDoctorReport(
        { TMUX: "/tmp/tmux-1000/default,1,0" },
        { provider: "anthropic", codex: UNCONFIGURED },
      ),
    ).toContain("multiplexer: tmux");
    expect(
      buildDoctorReport({ STY: "1234.pts-0" }, { provider: "anthropic", codex: UNCONFIGURED }),
    ).toContain("multiplexer: screen");
    expect(buildDoctorReport({}, { provider: "anthropic", codex: UNCONFIGURED })).toContain(
      "multiplexer: none",
    );
  });

  test("the honest degradation note is always present", () => {
    const r = buildDoctorReport({}, { provider: "anthropic", codex: UNCONFIGURED });
    expect(r).toContain("alt-screen is the default");
    expect(r).toContain("TUITOR_SCREEN_MODE=split-footer");
    expect(r).toContain("braille charts need");
  });

  test("split-footer screen mode is reflected from env", () => {
    const r = buildDoctorReport(
      { TUITOR_SCREEN_MODE: "split-footer" },
      { provider: "anthropic", codex: UNCONFIGURED },
    );
    expect(r).toContain("screen mode: split-footer");
  });
});

describe("buildDoctorReport — TUTOR section + next step", () => {
  test("a resolved provider reads 'good to go' and never prints a token", () => {
    const r = buildDoctorReport(
      { ANTHROPIC_API_KEY: "sk-secret" },
      { provider: "anthropic", codex: UNCONFIGURED },
    );
    expect(r).toContain("provider: anthropic (resolves)");
    expect(r).toContain("ANTHROPIC_API_KEY: set");
    expect(r).toContain("You are good to go");
    expect(r).not.toContain("sk-secret");
  });

  test("a stored Codex credential shows presence + the non-secret accountId, never the token", () => {
    const r = buildDoctorReport(
      { COLORTERM: "truecolor" },
      { provider: "openai-codex", codex: CONFIGURED },
    );
    expect(r).toContain("Codex credential: present (account acct_xyz)");
    expect(r).toContain("provider: openai-codex (resolves)");
    // (the real never-leaks-the-token guarantee is covered against a stored token in the runDoctor
    // integration tests below, where a real credential file with an access token exists.)
  });

  test("an unconfigured tutor REPORTS the error + the exact next step (never throws)", () => {
    const status: DoctorStatus = {
      error: "no tutor provider configured — run `tuitor login` ... or set ANTHROPIC_API_KEY",
      codex: UNCONFIGURED,
    };
    const r = buildDoctorReport({}, status);
    expect(r).toContain("provider: NOT CONFIGURED");
    expect(r).toContain("no tutor provider configured");
    expect(r).toContain("Codex credential: none (run `tuitor login`)");
    expect(r).toContain("ANTHROPIC_API_KEY: unset");
    expect(r).toContain("Next step: run `tuitor login`");
  });
});

describe("runDoctor — thin command, never throws, token-free", () => {
  let dir: string;
  let lines: string[];
  const out = (s: string) => lines.push(s);

  const FAKE_CODEX_HOME = {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: "fake.id.token",
      access_token: "fake-access-token",
      refresh_token: "fake-refresh-token",
      account_id: "acct_fake_doc",
    },
    last_refresh: "2026-06-13T00:00:00Z",
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tuitor-doctor-"));
    lines = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // A stubbed live check so these run network-free; the real verifyCodexCredential is integration-tested
  // by the live `tuitor doctor` path. ok:true stands in for a healthy OAuth refresh.
  const verifyOk = async () => ({ ok: true, detail: "OAuth token refreshes" });
  const verifyDead = async () => ({ ok: false, detail: "OpenAI Codex token refresh failed (400)" });

  test("a never-configured learner gets a clean report with the next step, no throw", async () => {
    await runDoctor({ TUITOR_DATA_DIR: dir }, out, verifyOk);
    const text = lines.join("");
    expect(text).toContain("provider: NOT CONFIGURED");
    expect(text).toContain("Next step: run `tuitor login`");
  });

  test("a logged-in Codex learner with a valid token reports resolves + accountId + good to go, never the token", async () => {
    const source = join(dir, "fake-codex-auth.json");
    writeFileSync(source, JSON.stringify(FAKE_CODEX_HOME), "utf-8");
    await importFromCodexHome(dir, source);
    await runDoctor({ TUITOR_DATA_DIR: dir }, out, verifyOk);
    const text = lines.join("");
    expect(text).toContain("provider: openai-codex (resolves)");
    expect(text).toContain("Codex credential: present (account acct_fake_doc)");
    expect(text).toContain("credential check: OK");
    expect(text).toContain("You are good to go");
    expect(text).not.toContain("fake-access-token");
    expect(text).not.toContain("fake-refresh-token");
  });

  test("a Codex credential present but with a dead OAuth token is NOT 'good to go' — it names the re-auth fix", async () => {
    const source = join(dir, "fake-codex-auth.json");
    writeFileSync(source, JSON.stringify(FAKE_CODEX_HOME), "utf-8");
    await importFromCodexHome(dir, source);
    await runDoctor({ TUITOR_DATA_DIR: dir }, out, verifyDead);
    const text = lines.join("");
    expect(text).toContain("provider: openai-codex (resolves)");
    expect(text).toContain("credential check: FAILED");
    expect(text).not.toContain("You are good to go");
    expect(text).toContain("Run `tuitor login` to re-authenticate");
  });

  test("an ANTHROPIC_API_KEY resolves anthropic; the key value is never printed", async () => {
    await runDoctor({ TUITOR_DATA_DIR: dir, ANTHROPIC_API_KEY: "sk-secret-doc" }, out, verifyOk);
    const text = lines.join("");
    expect(text).toContain("provider: anthropic (resolves)");
    expect(text).toContain("ANTHROPIC_API_KEY: set");
    expect(text).not.toContain("sk-secret-doc");
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_PROVIDER, type CodexAuthStatus, codexAuthPath } from "@tuitor/agent";
import { buildDoctorReport, type DoctorStatus, runDoctor } from "../src/doctor";

// `tuitor doctor` tests. buildDoctorReport is a PURE function of (env, status) — no process globals,
// no filesystem — so the terminal + tutor matrix is exercised directly. runDoctor is the thin command:
// it must NEVER throw on a missing provider (it REPORTS one), and it must never print a token.

const UNCONFIGURED: CodexAuthStatus = {
  provider: "openai-codex",
  configured: false,
};

const CONFIGURED: CodexAuthStatus = {
  provider: "openai-codex",
  configured: true,
  accountId: "acct_xyz",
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

  test("the screen-mode note is always present", () => {
    const r = buildDoctorReport({}, { provider: "anthropic", codex: UNCONFIGURED });
    expect(r).toContain("alt-screen is the default");
    expect(r).toContain("TUITOR_SCREEN_MODE=split-footer");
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

  // A stored Codex credential in pi's shape, as `tuitor login` leaves it.
  function plantCodexCredential(): void {
    const credential = {
      type: "oauth",
      access: "fake-access-token",
      refresh: "fake-refresh-token",
      accountId: "acct_fake_doc",
      expires: 0,
    };
    writeFileSync(codexAuthPath(dir), JSON.stringify({ [CODEX_PROVIDER]: credential }));
  }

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
  // A stubbed live model check, for the same reason; it records which model it was asked about.
  const probed: string[] = [];
  const probeOk = async (config: { model: string }) => {
    probed.push(config.model);
    return { ok: true, detail: "answered in 1.0 s" };
  };
  const probeRefused = async () => ({
    ok: false,
    detail: "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account",
  });

  test("a never-configured learner gets a clean report with the next step, no throw", async () => {
    await runDoctor({ TUITOR_DATA_DIR: dir }, out, verifyOk, probeOk);
    const text = lines.join("");
    expect(text).toContain("provider: NOT CONFIGURED");
    expect(text).not.toContain("model check");
    expect(text).toContain("Next step: run `tuitor login`");
  });

  test("a logged-in Codex learner with a valid token reports resolves + accountId + good to go, never the token", async () => {
    plantCodexCredential();
    probed.length = 0;
    await runDoctor({ TUITOR_DATA_DIR: dir }, out, verifyOk, probeOk);
    const text = lines.join("");
    expect(text).toContain("provider: openai-codex (resolves)");
    expect(text).toContain("model: gpt-6.2-sol (reasoning medium)");
    expect(text).toContain("model check: OK — answered in 1.0 s");
    expect(probed).toEqual(["gpt-6.2-sol"]);
    expect(text).toContain("Codex credential: present (account acct_fake_doc)");
    expect(text).toContain("credential check: OK");
    expect(text).toContain(
      "You are good to go — the tutor will run on openai-codex with gpt-6.2-sol.",
    );
    expect(text).not.toContain("fake-access-token");
    expect(text).not.toContain("fake-refresh-token");
  });

  test("a Codex credential present but with a dead OAuth token is NOT 'good to go' — it names the re-auth fix", async () => {
    plantCodexCredential();
    await runDoctor({ TUITOR_DATA_DIR: dir }, out, verifyDead, probeOk);
    const text = lines.join("");
    expect(text).toContain("provider: openai-codex (resolves)");
    expect(text).toContain("credential check: FAILED");
    // A dead token is a sign-in problem: the model check does not run on top of it.
    expect(text).not.toContain("model check");
    expect(text).not.toContain("You are good to go");
    expect(text).toContain("Run `tuitor login` to re-authenticate");
  });

  test("an ANTHROPIC_API_KEY resolves anthropic; the key value is never printed", async () => {
    await runDoctor(
      { TUITOR_DATA_DIR: dir, ANTHROPIC_API_KEY: "sk-secret-doc" },
      out,
      verifyOk,
      probeOk,
    );
    const text = lines.join("");
    expect(text).toContain("provider: anthropic (resolves)");
    expect(text).toContain("ANTHROPIC_API_KEY: set");
    expect(text).not.toContain("sk-secret-doc");
  });

  test("a model the account may not use is NOT 'good to go' — it names the model and the fix", async () => {
    // The live failure this check exists for: gpt-5.5 was in pi's catalog, the ChatGPT account refused
    // it, and doctor still said "good to go".
    plantCodexCredential();
    await runDoctor({ TUITOR_DATA_DIR: dir }, out, verifyOk, probeRefused);
    const text = lines.join("");
    expect(text).toContain("model check: FAILED");
    expect(text).not.toContain("You are good to go");
    expect(text).toContain("The tutor cannot use the model gpt-6.2-sol on openai-codex");
    // The refused model is the default, so the fix is to SET the override, not to unset it.
    expect(text).toContain("Set TUITOR_AGENT_MODEL to a model your account can use.");
    expect(text).not.toContain("Unset TUITOR_AGENT_MODEL");
  });

  test("a sign-in rejected before its expiry says to log in, not to change the model", async () => {
    plantCodexCredential();
    await runDoctor({ TUITOR_DATA_DIR: dir }, out, verifyOk, async () => ({
      ok: false,
      detail: "Your token has expired",
      signInRejected: true,
    }));
    const text = lines.join("");
    expect(text).toContain("model check: FAILED — Your token has expired");
    expect(text).toContain("Run `tuitor login` to re-authenticate");
    expect(text).not.toContain("TUITOR_AGENT_MODEL");
    expect(text).not.toContain("You are good to go");
  });

  test("a refused override model says to unset the override", async () => {
    plantCodexCredential();
    await runDoctor(
      { TUITOR_DATA_DIR: dir, TUITOR_AGENT_MODEL: "gpt-5.5" },
      out,
      verifyOk,
      probeRefused,
    );
    const text = lines.join("");
    expect(text).toContain("The tutor cannot use the model gpt-5.5 on openai-codex");
    expect(text).toContain("Unset TUITOR_AGENT_MODEL to use the default");
  });
});

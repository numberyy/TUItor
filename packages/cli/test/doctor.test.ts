import { describe, expect, test } from "bun:test";
import type { CodexAuthStatus } from "@tuitor/agent";
import { buildDoctorReport } from "../src/doctor";

// The TERMINAL lines of `tuitor doctor` that no journey reads. buildDoctorReport is a pure function of
// (env, status), so these call it directly.

const UNCONFIGURED: CodexAuthStatus = {
  provider: "openai-codex",
  configured: false,
};

describe("buildDoctorReport — TERMINAL section", () => {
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

  test("server error details ending with a period do not render a double period", () => {
    const r = buildDoctorReport(
      {},
      {
        provider: "openai-codex",
        codex: { provider: "openai-codex", configured: true },
        modelCheck: {
          ok: false,
          detail: "Your authentication token has expired. Please try refreshing it.",
          fix: "Run `tuitor login` to sign in again.",
        },
      },
    );
    expect(r).toContain("Please try refreshing it.\n");
    expect(r).not.toContain("..");
  });
});

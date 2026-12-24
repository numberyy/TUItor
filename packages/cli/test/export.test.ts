import { describe, expect, test } from "bun:test";
import type { TrackExport } from "@tuitor/schemas";
import { buildDoctorReport } from "../src/doctor";
import { formatTrackMarkdown } from "../src/export";

describe("formatTrackMarkdown — zero-token study note export", () => {
  test("renders skill map, grounded sources, misconceptions, and code snippets cleanly", () => {
    const sample: TrackExport = {
      track: "track:sdpa",
      topic: "PyTorch Attention",
      targetLevel: 4,
      phase: "teach",
      overall: 0.5,
      exportedAtMs: Date.UTC(2026, 11, 24),
      sources: [{ path: "sdpa.py", language: "python" }],
      concepts: [
        {
          id: "scaling",
          label: "sqrt(d_k) scaling",
          level: 3,
          due: 1,
          misconceptions: ["divides by d_k instead of sqrt(d_k)"],
        },
        { id: "causal-mask", label: "causal masking", level: 1, due: 0, misconceptions: [] },
      ],
      cards: [
        {
          turn: 1,
          concept: "scaling",
          label: "sqrt(d_k) scaling",
          targetLevel: 3,
          verdict: "wrong",
          misconception: "divides by d_k instead of sqrt(d_k)",
          question: {
            concept: "scaling",
            targetLevel: 3,
            form: "flaw",
            kind: "free",
            snippet: {
              language: "python",
              filename: "sdpa.py",
              startLine: 10,
              highlightLines: [11],
              code: "scores = q @ k.transpose(-2, -1)\nprobs = scores.softmax(dim=-1)",
            },
            text: "Why does softmax saturate here when d_k = 128?",
            modelAnswer: "Dot-product variance grows as d_k; divide by sqrt(d_k) before softmax.",
          },
          explain: "Var(q · k) = d_k for unit-variance components.",
        },
      ],
    };

    const md = formatTrackMarkdown(sample);
    expect(md).toContain("# PyTorch Attention");
    expect(md).toContain("- **Grounded sources:** `sdpa.py` (python)");
    expect(md).toContain(
      "| sqrt(d_k) scaling (`scaling`) | 3/5 | 1 | divides by d_k instead of sqrt(d_k) |",
    );
    expect(md).toContain("*sdpa.py:10–11*");
    expect(md).toContain("```python\nscores = q @ k.transpose(-2, -1)");
    expect(md).toContain("**Answer:** Dot-product variance grows as d_k");
    expect(md).toContain("> **Misconception:** divides by d_k instead of sqrt(d_k)");
  });
});

describe("buildDoctorReport — RUNNER section", () => {
  test("omits RUNNER when disabled, and reports status when TUITOR_CODE_RUNNER=podman", () => {
    const base = {
      provider: "openai-codex",
      model: { id: "gpt-6.2-sol" },
      codex: { provider: "openai-codex" as const, configured: true },
      modelCheck: { ok: true, detail: "answered in 1.0s" },
    };
    const withoutRunner = buildDoctorReport(
      {},
      { ...base, runner: { enabled: false, ok: true, detail: "disabled" } },
    );
    expect(withoutRunner).not.toContain("RUNNER");

    const withRunner = buildDoctorReport(
      { TUITOR_CODE_RUNNER: "podman" },
      { ...base, runner: { enabled: true, ok: true, detail: "podman version 5.4.0 (pull=never)" } },
    );
    expect(withRunner).toContain("RUNNER");
    expect(withRunner).toContain("podman: OK — podman version 5.4.0");
  });
});

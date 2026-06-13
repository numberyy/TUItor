import { describe, expect, test } from "bun:test";
import type { JudgeRequest } from "@tuitor/schemas";
import { buildJudgePrompt, parseVerdict } from "../src/judge-port";
import { ScriptedJudge, ScriptedJudgeError } from "../src/scripted-judge";

// The judge client's pure pieces (v0.2): the fixed rubric prompt, the verdict parser (with the
// tolerance that lets the loop retry then defer), and the deterministic ScriptedJudge (the
// zero-token driver). The model adapter and the socket loop are exercised in the Dispatch/integration
// tests; these are the token-free units.

const REQUEST: JudgeRequest = {
  version: 1,
  id: 1,
  item: {
    version: 1,
    id: "e1",
    graderType: "judged",
    status: "scheduled",
    prompt: "Explain ownership.",
    body: { format: "explain_back", rubric: "say it back" },
    hints: [
      { level: 1, text: "h1" },
      { level: 2, text: "h2" },
      { level: 3, text: "h3" },
    ],
    artifactRef: { artifact: "prefab", name: "explain", props: {} },
    conceptLinks: ["c1"],
    episodeAnchor: "a1",
    provenance: { sessionId: "s1", tainted: false },
  },
  prompt: "Explain ownership.",
  rubric: {
    version: 1,
    criteria: [{ id: "c", description: "explains move semantics" }],
    confidenceThreshold: 0.7,
  },
  response: "ownership moves on assignment",
  session: "sess",
};

describe("buildJudgePrompt — the fixed rubric prompt (deterministic)", () => {
  test("includes the prompt, every criterion, and the learner's response", () => {
    const prompt = buildJudgePrompt(REQUEST);
    expect(prompt).toContain("Explain ownership.");
    expect(prompt).toContain("explains move semantics");
    expect(prompt).toContain("ownership moves on assignment");
    // The same request yields the same prompt every time (no clock, no randomness).
    expect(buildJudgePrompt(REQUEST)).toBe(prompt);
  });
});

describe("parseVerdict — tolerant parse, strict validation", () => {
  test("a clean JSON object parses", () => {
    const v = parseVerdict(
      '{"verdict":"solid","misconceptions":[],"confidence":0.9,"rationale":"ok"}',
    );
    expect(v?.verdict).toBe("solid");
  });

  test("JSON wrapped in prose is extracted", () => {
    const v = parseVerdict(
      'Here is my verdict: {"verdict":"gaps","misconceptions":["m"],"confidence":0.6,"rationale":"r"} — done.',
    );
    expect(v?.verdict).toBe("gaps");
    expect(v?.confidence).toBe(0.6);
  });

  test("an already-shaped object parses (the scripted path)", () => {
    const v = parseVerdict({
      verdict: "wrong",
      misconceptions: [],
      confidence: 0.95,
      rationale: "no",
    });
    expect(v?.verdict).toBe("wrong");
  });

  test("non-JSON returns null (the loop retries then defers)", () => {
    expect(parseVerdict("I cannot produce JSON")).toBeNull();
  });

  test("a structurally invalid verdict returns null (out-of-range confidence)", () => {
    expect(
      parseVerdict('{"verdict":"solid","misconceptions":[],"confidence":2,"rationale":"x"}'),
    ).toBeNull();
  });

  test("an unknown verdict tier returns null", () => {
    expect(
      parseVerdict('{"verdict":"perfect","misconceptions":[],"confidence":0.9,"rationale":"x"}'),
    ).toBeNull();
  });
});

describe("ScriptedJudge — the deterministic zero-token driver", () => {
  test("returns its outputs in order, one per judge() call", async () => {
    const judge = new ScriptedJudge([
      { verdict: "solid", misconceptions: [], confidence: 0.9, rationale: "a" },
      { verdict: "wrong", misconceptions: [], confidence: 0.8, rationale: "b" },
    ]);
    expect(parseVerdict(await judge.judge(REQUEST))?.verdict).toBe("solid");
    expect(parseVerdict(await judge.judge(REQUEST))?.verdict).toBe("wrong");
    expect(judge.remaining()).toBe(0);
  });

  test("a function output can key off the request (deterministic by item)", async () => {
    const judge = new ScriptedJudge([
      (r: JudgeRequest) => ({
        verdict: r.item.id === "e1" ? "solid" : "wrong",
        misconceptions: [],
        confidence: 0.9,
        rationale: "by id",
      }),
    ]);
    expect(parseVerdict(await judge.judge(REQUEST))?.verdict).toBe("solid");
  });

  test("exhausting the script is a loud failure (a missing fixture, never a silent skip)", () => {
    const judge = new ScriptedJudge([]);
    expect(() => judge.judge(REQUEST)).toThrow(ScriptedJudgeError);
  });

  test("a malformed scripted output flows through to a null parse (defer path)", async () => {
    const judge = new ScriptedJudge(["not json at all"]);
    expect(parseVerdict(await judge.judge(REQUEST))).toBeNull();
  });
});

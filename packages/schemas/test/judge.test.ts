import { describe, expect, test } from "bun:test";
import { Item as ItemSchema, JudgeRequest, JudgeRubric, JudgeVerdict } from "@tuitor/schemas";

// Judge schemas (v0.2; prerequisites §3). The rubric is pre-authored on the explain-back Item like
// its hints; the verdict is the judge's structured output, Zod-validated (a guessing judge corrupts
// scheduling, so the shapes — confidence range, verdict enum — are load-bearing). Additive: a v0.1
// explain-back with no judgeRubric still parses and always defers to the learner.

const RUBRIC = {
  version: 1 as const,
  criteria: [{ id: "c1", description: "explains the concept" }],
  confidenceThreshold: 0.7,
};

describe("JudgeRubric — pre-authored on the explain-back body", () => {
  test("a rubric with criteria + a confidence floor parses", () => {
    expect(JudgeRubric.safeParse(RUBRIC).success).toBe(true);
  });

  test("an empty criteria list is refused (a rubric must say what to grade)", () => {
    expect(JudgeRubric.safeParse({ ...RUBRIC, criteria: [] }).success).toBe(false);
  });

  test("a confidence floor outside [0,1] is refused", () => {
    expect(JudgeRubric.safeParse({ ...RUBRIC, confidenceThreshold: 1.5 }).success).toBe(false);
    expect(JudgeRubric.safeParse({ ...RUBRIC, confidenceThreshold: -0.1 }).success).toBe(false);
  });

  test("the wrong rubric version is refused", () => {
    expect(JudgeRubric.safeParse({ ...RUBRIC, version: 2 }).success).toBe(false);
  });
});

describe("explain-back body — judgeRubric is additive", () => {
  function explainBack(judgeRubric?: unknown): unknown {
    return {
      version: 1,
      id: "e1",
      graderType: "judged",
      status: "proposed",
      prompt: "Explain ownership.",
      body: { format: "explain_back", rubric: "say it back", judgeRubric },
      hints: [
        { level: 1, text: "h1" },
        { level: 2, text: "h2" },
        { level: 3, text: "h3" },
      ],
      artifactRef: { artifact: "prefab", name: "explain", props: {} },
      conceptLinks: ["c1"],
      episodeAnchor: "a1",
      provenance: { sessionId: "s1", tainted: false },
    };
  }

  test("a v0.1 explain-back with no judgeRubric still parses (always-defer path)", () => {
    const parsed = ItemSchema.safeParse(explainBack(undefined));
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.body.format === "explain_back") {
      expect(parsed.data.body.judgeRubric).toBeUndefined();
    }
  });

  test("a judgeRubric on the body round-trips", () => {
    const parsed = ItemSchema.safeParse(explainBack(RUBRIC));
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.body.format === "explain_back") {
      expect(parsed.data.body.judgeRubric?.confidenceThreshold).toBe(0.7);
    }
  });

  test("a malformed judgeRubric is refused at the Item boundary", () => {
    expect(ItemSchema.safeParse(explainBack({ ...RUBRIC, criteria: [] })).success).toBe(false);
  });
});

describe("JudgeVerdict — the judge's structured output", () => {
  const GOOD = { verdict: "solid", misconceptions: [], confidence: 0.9, rationale: "clear" };

  test("a well-formed verdict parses", () => {
    expect(JudgeVerdict.safeParse(GOOD).success).toBe(true);
  });

  test("only the three verdict tiers are admitted", () => {
    for (const v of ["wrong", "gaps", "solid"]) {
      expect(JudgeVerdict.safeParse({ ...GOOD, verdict: v }).success).toBe(true);
    }
    expect(JudgeVerdict.safeParse({ ...GOOD, verdict: "maybe" }).success).toBe(false);
  });

  test("confidence outside [0,1] is refused", () => {
    expect(JudgeVerdict.safeParse({ ...GOOD, confidence: 1.2 }).success).toBe(false);
    expect(JudgeVerdict.safeParse({ ...GOOD, confidence: -0.5 }).success).toBe(false);
  });

  test("a missing field is refused (no partial verdicts)", () => {
    const { confidence, ...partial } = GOOD;
    expect(JudgeVerdict.safeParse(partial).success).toBe(false);
  });
});

describe("JudgeRequest — the work envelope handed to the judge", () => {
  const REQ = {
    version: 1,
    id: 3,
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
    rubric: RUBRIC,
    response: "the learner's explanation",
    session: "sess",
  };

  test("a full request parses", () => {
    expect(JudgeRequest.safeParse(REQ).success).toBe(true);
  });

  test("a request carrying a malformed Item is refused", () => {
    expect(JudgeRequest.safeParse({ ...REQ, item: { id: "e1" } }).success).toBe(false);
  });
});

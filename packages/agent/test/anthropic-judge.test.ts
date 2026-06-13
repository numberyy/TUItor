import { describe, expect, test } from "bun:test";
import type { JudgeRequest } from "@tuitor/schemas";
import { AnthropicJudge } from "../src/anthropic-judge";
import type { ApiKeyConfig } from "../src/config";
import { parseVerdict } from "../src/judge-port";

// G-3 (live-session-loop design §5): the AnthropicJudge model-response extraction — filter the
// content array to TextBlocks, join their text — had no test, because judge() makes a live Messages
// API call. Here we feed a HARD-CODED Anthropic-shaped response through the real extraction by
// stubbing the SDK client (a fake messages.create), so the genuine filter+join in anthropic-judge.ts
// runs, then through the real parseVerdict, and we assert the JudgeVerdict shape. ZERO API calls: the
// network is replaced by the stub, never reached. The fixture deliberately carries a non-text block
// to prove the filter drops it, and a malformed/empty case to prove the defer path (parse → null,
// which the loop turns into a below-confidence defer).

const CONFIG: ApiKeyConfig = {
  auth: "apiKey",
  provider: "anthropic",
  model: "claude-haiku-4-5-20251001",
  apiKey: "test-key-never-used",
  contextBudget: 150_000,
};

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

// A hard-coded Anthropic Messages response shaped like the SDK returns: a `content` array of blocks.
// `content` is the only field the extraction reads. The stub replaces the judge's SDK client so
// judge() runs its real extraction without touching the network.
function judgeWith(content: unknown[]): AnthropicJudge {
  const judge = new AnthropicJudge(CONFIG);
  let createCalls = 0;
  // biome-ignore lint/suspicious/noExplicitAny: replacing the private SDK client with a stub.
  (judge as any).client = {
    messages: {
      create: (_params: unknown) => {
        createCalls += 1;
        return Promise.resolve({ content });
      },
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: expose the call counter for the no-network assertion.
  (judge as any).createCalls = () => createCalls;
  return judge;
}

describe("AnthropicJudge — model-response extraction (G-3, zero API calls)", () => {
  test("filters to TextBlocks, joins their text, and parses to a JudgeVerdict", async () => {
    // A content array with a non-text block (tool_use) interleaved to prove the filter drops it: only
    // the two text blocks survive, joined in order to form the verdict JSON.
    const judge = judgeWith([
      {
        type: "text",
        text: '{"verdict":"gaps","misconceptions":["m1","m2"],',
      },
      // A non-text block that ALSO carries a `text` field — if the TextBlock filter were dropped, this
      // junk would be spliced into the middle of the JSON and corrupt the verdict. The filter must
      // exclude it by `type`, not by the absence of a text field.
      { type: "tool_use", id: "tu_1", name: "noop", input: {}, text: "GARBAGE" },
      {
        type: "text",
        text: '"confidence":0.82,"rationale":"mostly right, missed the move"}',
      },
    ]);

    const raw = await judge.judge(REQUEST);
    // The join is over the text blocks only — the tool_use block contributed nothing.
    expect(raw).toBe(
      '{"verdict":"gaps","misconceptions":["m1","m2"],' +
        '"confidence":0.82,"rationale":"mostly right, missed the move"}',
    );

    const verdict = parseVerdict(raw);
    expect(verdict).not.toBeNull();
    expect(verdict?.verdict).toBe("gaps");
    expect(verdict?.misconceptions).toEqual(["m1", "m2"]);
    expect(verdict?.confidence).toBe(0.82);
    expect(verdict?.rationale).toBe("mostly right, missed the move");

    // No network: exactly one stubbed create, no live call.
    // biome-ignore lint/suspicious/noExplicitAny: reading the test-only counter.
    expect((judge as any).createCalls()).toBe(1);
  });

  test("a content array with no text blocks extracts the empty string → defer path", async () => {
    // The model returned only a non-text block (e.g. a tool_use). The filter drops it, the join is
    // empty, parseVerdict("") is null — the loop's below-confidence defer (never a guessed grade).
    const judge = judgeWith([{ type: "tool_use", id: "tu_1", name: "noop", input: {} }]);
    const raw = await judge.judge(REQUEST);
    expect(raw).toBe("");
    expect(parseVerdict(raw)).toBeNull();
  });

  test("text blocks that join to non-JSON prose extract, then parse to null → defer path", async () => {
    // A judge that answers in prose instead of the demanded JSON object: extraction succeeds (the text
    // is returned), parsing fails, and the loop defers to the learner rather than inventing a grade.
    const judge = judgeWith([
      { type: "text", text: "I am not sure how to grade this " },
      { type: "text", text: "explanation." },
    ]);
    const raw = await judge.judge(REQUEST);
    expect(raw).toBe("I am not sure how to grade this explanation.");
    expect(parseVerdict(raw)).toBeNull();
  });

  test("an empty content array extracts the empty string → defer path", async () => {
    // The malformed/empty-content edge the task calls out: nothing to filter, the join is empty.
    const judge = judgeWith([]);
    const raw = await judge.judge(REQUEST);
    expect(raw).toBe("");
    expect(parseVerdict(raw)).toBeNull();
  });
});

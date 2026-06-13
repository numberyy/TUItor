import { describe, expect, test } from "bun:test";
import {
  DispatchRequest,
  type DispatchRequest as DispatchRequestType,
  DispatchResponse,
  type DispatchResponse as DispatchResponseType,
  type Item,
  Item as ItemSchema,
  Manifest,
  PROTOCOL_VERSION,
  Scene,
  type Signal,
  Signal as SignalSchema,
  sceneTextOutline,
} from "@tuitor/schemas";

describe("Signal catalog", () => {
  const attempted: Signal = {
    kind: "attempted",
    item: "item_42",
    activity: "act_1",
    response: "B",
    outcome: { adapter: "deterministic", correct: true },
    hintsUsed: 0,
    context: "lesson",
  };

  test("valid signal parses and round-trips", () => {
    const parsed = SignalSchema.parse(attempted);
    expect(parsed).toEqual(attempted);
  });

  test("judged attempt carries a GradeReport", () => {
    const judged: Signal = {
      kind: "attempted",
      item: "item_7",
      activity: "act_1",
      response: "a closure captures its environment",
      outcome: {
        adapter: "judged",
        report: { fsrsGrade: "good", confidence: 0.8, misconception: "borrow_move_confusion" },
      },
      hintsUsed: 1,
      context: "review",
    };
    expect(SignalSchema.parse(judged)).toEqual(judged);
  });

  test("unknown signal kind is rejected", () => {
    expect(SignalSchema.safeParse({ kind: "loaded_source", item: "x" }).success).toBe(false);
  });
});

describe("Dispatch envelope", () => {
  const request: DispatchRequestType = {
    protocolVersion: PROTOCOL_VERSION,
    callId: "c1",
    caller: "renderer",
    method: "record",
    params: { kind: "attempted" },
    context: { nowMs: 1000 },
  };

  test("valid request round-trips", () => {
    expect(DispatchRequest.parse(request)).toEqual(request);
  });

  test("wrong protocol version is rejected", () => {
    expect(DispatchRequest.safeParse({ ...request, protocolVersion: 999 }).success).toBe(false);
  });

  test("a Refusal is a structured response, not an error", () => {
    const response: DispatchResponseType = {
      protocolVersion: PROTOCOL_VERSION,
      callId: "c1",
      elapsedMs: 2,
      result: {
        outcome: "refusal",
        refusal: {
          refused: "reveal",
          reason: "no attempt on item_42",
          permitted: [{ method: "hint", description: "hint level 1 available" }],
        },
      },
    };
    expect(DispatchResponse.parse(response)).toEqual(response);
  });
});

describe("Scene (code node)", () => {
  const scene = {
    version: 1 as const,
    root: {
      type: "code" as const,
      id: "n1",
      source: "let x = 1;\nlet y = x;",
      language: "rust",
      highlight: [{ line: 2 }],
      gutter: [{ line: 2, text: "x is moved here" }],
    },
  };

  test("valid scene round-trips", () => {
    expect(Scene.parse(scene)).toEqual(scene);
  });

  test("mechanical text outline degrades with no model", () => {
    expect(sceneTextOutline(Scene.parse(scene))).toBe("let x = 1;\nlet y = x;  // x is moved here");
  });

  test("unknown scene node type is rejected", () => {
    expect(Scene.safeParse({ version: 1, root: { type: "graph", id: "g1" } }).success).toBe(false);
  });
});

describe("Manifest v1", () => {
  test("valid prefab manifest round-trips", () => {
    const manifest = {
      manifestVersion: 1 as const,
      name: "quiz",
      version: "1.0.0",
      description: "A multiple-choice question with one correct answer.",
      propsSchema: { type: "object" },
      events: [{ name: "answered", payloadSchema: { type: "object" } }],
      capabilities: ["none" as const],
      provenance: { sessionId: "s1", tainted: false },
    };
    expect(Manifest.parse(manifest)).toEqual(manifest);
  });
});

describe("Item content schema", () => {
  function makeItem(hints: Item["hints"]): unknown {
    return {
      version: 1,
      id: "item_42",
      graderType: "deterministic",
      status: "proposed",
      prompt: "Which keyword borrows immutably?",
      body: { format: "mcq", options: ["&", "&mut", "move"], answerIndex: 0 },
      hints,
      artifactRef: { artifact: "prefab", name: "quiz", props: {} },
      conceptLinks: ["concept_borrow"],
      episodeAnchor: "act_1",
      provenance: { sessionId: "s1", tainted: false },
    };
  }

  test("review-eligible item with full hint ladder parses", () => {
    const item = makeItem([
      { level: 1, text: "think about references" },
      { level: 2, text: "& vs &mut" },
      { level: 3, text: "& is the shared borrow" },
    ]) as Item;
    expect(ItemSchema.parse(item)).toEqual(item);
  });

  test("missing hint level is rejected by the refinement", () => {
    const item = makeItem([
      { level: 1, text: "a" },
      { level: 1, text: "b" },
      { level: 2, text: "c" },
    ]);
    expect(ItemSchema.safeParse(item).success).toBe(false);
  });
});

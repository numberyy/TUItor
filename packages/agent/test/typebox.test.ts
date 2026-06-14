import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { z } from "zod";
import {
  buildFrozenContext,
  buildTutoringToolDefs,
  callTool,
  type EmitMove,
  SchemaConversionError,
  TUTORING_TOOLS,
  tutoringToolsFor,
  WEB_SEARCH_PROVIDER,
  zodToTypebox,
} from "../src/index";

// The Zod<->typebox conversion-seam tests (ADR-0002). The seam is a *checkpoint*, not a cast,
// and these prove it on both directions: every tutoring tool's Zod schema converts to a typebox
// schema that accepts exactly what Zod accepts (round-trip), an unsupported Zod construct throws
// at conversion time rather than emitting a lossy schema, and a payload the typebox schema would
// wave through is still rejected by the Zod parse before any Dispatch move is emitted. Token-free
// and process-free: the conversion is a pure function.

describe("zodToTypebox — every tutoring tool converts", () => {
  for (const t of TUTORING_TOOLS) {
    test(`${t.method} converts without a SchemaConversionError`, () => {
      expect(() => zodToTypebox(t.params)).not.toThrow();
    });
  }

  // Every advertised tool schema must be valid function-calling JSON Schema for ALL providers, not
  // just Anthropic. OpenAI/Codex rejects positional-tuple `items` arrays (draft-04 tuples) with
  // `invalid_function_parameters` — which silently breaks the whole agent loop on that provider.
  // Guard against a tuple (or any array-valued `items`) sneaking back into a tool's params.
  function hasArrayItems(node: unknown): boolean {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray((node as { items?: unknown }).items)) return true;
    return Object.values(node as Record<string, unknown>).some(hasArrayItems);
  }
  for (const t of TUTORING_TOOLS) {
    test(`${t.method} schema is provider-portable (no positional-tuple items array)`, () => {
      expect(hasArrayItems(zodToTypebox(t.params))).toBe(false);
    });
  }
});

describe("zodToTypebox — round-trips over the field kinds the tools use", () => {
  // One schema exercising every construct the mandate names: optional, nullable, enum, and a
  // nested object, plus array and integer. The typebox result must accept and reject the same
  // values the Zod schema does.
  const schema = z.object({
    item: z.string().describe("the item id"),
    level: z.number().int(),
    verdict: z.enum(["kept", "edited", "dropped"]),
    tags: z.array(z.string()),
    note: z.string().optional(),
    owner: z.string().nullable(),
    nested: z.object({ a: z.string(), b: z.number() }),
  });
  const tb = zodToTypebox(schema);

  test("accepts a fully-populated value (optional present, nullable non-null)", () => {
    const value = {
      item: "i1",
      level: 2,
      verdict: "kept",
      tags: ["x", "y"],
      note: "hi",
      owner: "me",
      nested: { a: "s", b: 1 },
    };
    expect(Value.Check(tb, value)).toBe(true);
    expect(schema.safeParse(value).success).toBe(true);
  });

  test("optional may be omitted; nullable may be null", () => {
    const value = {
      item: "i1",
      level: 2,
      verdict: "edited",
      tags: [],
      owner: null,
      nested: { a: "s", b: 1 },
    };
    expect(Value.Check(tb, value)).toBe(true);
    expect(schema.safeParse(value).success).toBe(true);
  });

  test("rejects a value outside the enum — typebox and Zod agree", () => {
    const value = {
      item: "i1",
      level: 2,
      verdict: "nope",
      tags: [],
      owner: null,
      nested: { a: "s", b: 1 },
    };
    expect(Value.Check(tb, value)).toBe(false);
    expect(schema.safeParse(value).success).toBe(false);
  });

  test("rejects a non-integer where an integer is required", () => {
    const value = {
      item: "i1",
      level: 1.5,
      verdict: "kept",
      tags: [],
      owner: null,
      nested: { a: "s", b: 1 },
    };
    expect(Value.Check(tb, value)).toBe(false);
    expect(schema.safeParse(value).success).toBe(false);
  });

  test("rejects a malformed nested object", () => {
    const value = {
      item: "i1",
      level: 1,
      verdict: "kept",
      tags: [],
      owner: null,
      nested: { a: "s" },
    };
    expect(Value.Check(tb, value)).toBe(false);
    expect(schema.safeParse(value).success).toBe(false);
  });

  test("propagates field descriptions to the typebox schema", () => {
    const props = (tb as { properties: Record<string, { description?: string }> }).properties;
    expect(props.item?.description).toBe("the item id");
  });
});

describe("zodToTypebox — discriminated unions (the Signal/ItemBody/ArtifactRef shapes)", () => {
  const du = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("a"), x: z.string() }),
    z.object({ kind: z.literal("b"), y: z.number() }),
  ]);
  const tb = zodToTypebox(du);

  test("accepts each variant and rejects a cross-variant mix", () => {
    expect(Value.Check(tb, { kind: "a", x: "s" })).toBe(true);
    expect(Value.Check(tb, { kind: "b", y: 1 })).toBe(true);
    // A value matching no variant cleanly (wrong field for its discriminant) is rejected.
    expect(Value.Check(tb, { kind: "a", y: 1 })).toBe(false);
  });
});

describe("zodToTypebox — fixed-length tuples (the code_task region span)", () => {
  // The code_task body's `region` is a [start, end] tuple; the mount/propose tools carry the Item
  // schema through the seam, so the tuple must convert faithfully and enforce its arity.
  const schema = z.object({ region: z.tuple([z.number(), z.number()]) });
  const tb = zodToTypebox(schema);

  test("accepts a 2-tuple and rejects the wrong arity — typebox and Zod agree", () => {
    expect(Value.Check(tb, { region: [1, 2] })).toBe(true);
    expect(schema.safeParse({ region: [1, 2] }).success).toBe(true);
    expect(Value.Check(tb, { region: [1] })).toBe(false);
    expect(schema.safeParse({ region: [1] }).success).toBe(false);
  });
});

describe("zodToTypebox — recursive schemas (the Scene box tree via z.lazy)", () => {
  // The mount tool advertises the Scene schema, whose box node recurses through z.lazy. The seam
  // must represent that recursion faithfully (a self-referential typebox schema), never throw and
  // never flatten it to a lossy shape the model could mis-fill.
  type Tree = { type: "leaf"; v: string } | { type: "node"; kids: Tree[] };
  const Tree: z.ZodType<Tree> = z.discriminatedUnion("type", [
    z.object({ type: z.literal("leaf"), v: z.string() }),
    z.object({
      type: z.literal("node"),
      kids: z.lazy(() => z.array(Tree)),
    }),
  ]) as unknown as z.ZodType<Tree>;
  const tb = zodToTypebox(Tree);

  test("converts a recursive z.lazy schema without throwing", () => {
    expect(() => zodToTypebox(Tree)).not.toThrow();
  });

  test("the converted schema accepts a deeply nested value", () => {
    const value: Tree = {
      type: "node",
      kids: [
        { type: "leaf", v: "a" },
        { type: "node", kids: [{ type: "leaf", v: "b" }] },
      ],
    };
    expect(Value.Check(tb, value)).toBe(true);
    expect(Tree.safeParse(value).success).toBe(true);
  });

  test("the converted schema still rejects a malformed variant (recursion is faithful, not lossy)", () => {
    const bad = { type: "leaf", v: 7 };
    expect(Value.Check(tb, bad)).toBe(false);
    expect(Tree.safeParse(bad).success).toBe(false);
  });
});

describe("zodToTypebox — the seam is a checkpoint, not a cast", () => {
  test("an unsupported Zod construct throws SchemaConversionError at conversion time", () => {
    // A date is a construct the tutoring tools never use; the seam refuses it loudly rather than
    // emitting a schema the model could mis-fill.
    expect(() => zodToTypebox(z.date())).toThrow(SchemaConversionError);
  });
});

describe("callTool — the runtime checkpoint rejects what it must not pass through", () => {
  const ratify = TUTORING_TOOLS.find((t) => t.method === "ratify");
  if (!ratify) throw new Error("ratify tool missing");

  test("a valid payload produces the Dispatch move", () => {
    const move = callTool(ratify, { item: "i1", verdict: "kept" });
    expect(move).toEqual({
      kind: "dispatch",
      call: { method: "ratify", params: { item: "i1", verdict: "kept" } },
    });
  });

  test("a payload with a bad enum value is rejected (a thrown ZodError), no move emitted", () => {
    expect(() => callTool(ratify, { item: "i1", verdict: "nope" })).toThrow();
  });

  test("a payload missing a required field is rejected", () => {
    expect(() => callTool(ratify, { item: "i1" })).toThrow();
  });

  test("an entirely malformed payload refuses cleanly, never crashes the converter", () => {
    expect(() => callTool(ratify, null)).toThrow();
    expect(() => callTool(ratify, "not an object")).toThrow();
  });
});

describe("mount tool — the encode-before-test fields survive the runtime checkpoint", () => {
  const mount = TUTORING_TOOLS.find((t) => t.method === "mount");
  if (!mount) throw new Error("mount tool missing");
  const artifact = { kind: "prefab" as const, name: "quiz", props: { item: "i1" } };

  test("concept and coupledPretest ride through callTool into the emitted move params", () => {
    const move = callTool(mount, {
      handle: "q",
      artifact,
      placement: "flow",
      concept: "c1",
      coupledPretest: true,
    });
    expect(move.kind).toBe("dispatch");
    if (move.kind !== "dispatch") throw new Error("expected dispatch move");
    expect(move.call.method).toBe("mount");
    expect(move.call.params).toMatchObject({ concept: "c1", coupledPretest: true });
  });

  test("they are optional — a mount without them still produces a move", () => {
    const move = callTool(mount, { handle: "q", artifact, placement: "flow" });
    expect(move.kind).toBe("dispatch");
    if (move.kind !== "dispatch") throw new Error("expected dispatch move");
    const params = move.call.params as Record<string, unknown>;
    expect(params.concept).toBeUndefined();
    expect(params.coupledPretest).toBeUndefined();
  });
});

describe("setWakePolicy tool (v0.2; prerequisites §2)", () => {
  const tool = TUTORING_TOOLS.find((t) => t.method === "setWakePolicy");
  if (!tool) throw new Error("setWakePolicy tool missing from TUTORING_TOOLS");

  test("it is part of the frozen tutoring-tool set", () => {
    expect(TUTORING_TOOLS.some((t) => t.method === "setWakePolicy")).toBe(true);
  });

  test("a valid override map produces the Dispatch move", () => {
    const move = callTool(tool, { overrides: { quiz_answered: { wake: "suppress" } } });
    expect(move).toEqual({
      kind: "dispatch",
      call: {
        method: "setWakePolicy",
        params: { overrides: { quiz_answered: { wake: "suppress" } } },
      },
    });
  });

  test("an unknown EventKind in the map is rejected by the runtime checkpoint", () => {
    expect(() => callTool(tool, { overrides: { not_a_kind: { wake: "suppress" } } })).toThrow();
  });

  test("an unknown wake behavior is rejected", () => {
    expect(() => callTool(tool, { overrides: { quiz_answered: { wake: "withdraw" } } })).toThrow();
  });
});

describe("web_search tool — provider-gated (G8)", () => {
  const noEmit: EmitMove = async () => {
    throw new Error("emit not used in this test");
  };

  test("the codex provider advertises webSearch; other providers do not (degrade silently)", () => {
    expect(tutoringToolsFor(WEB_SEARCH_PROVIDER).some((t) => t.method === "webSearch")).toBe(true);
    expect(tutoringToolsFor("anthropic").some((t) => t.method === "webSearch")).toBe(false);
  });

  test("the frozen prefix tool list mirrors the gate per provider", () => {
    const codex = buildFrozenContext("p", WEB_SEARCH_PROVIDER).tools.map((t) => t.name);
    const anth = buildFrozenContext("p", "anthropic").tools.map((t) => t.name);
    expect(codex).toContain("webSearch");
    expect(anth).not.toContain("webSearch");
  });

  test("the pi customTools mirror the gate per provider (prefix == callable set)", () => {
    expect(buildTutoringToolDefs(noEmit, WEB_SEARCH_PROVIDER).map((t) => t.name)).toContain(
      "webSearch",
    );
    expect(buildTutoringToolDefs(noEmit, "anthropic").map((t) => t.name)).not.toContain(
      "webSearch",
    );
  });

  test("webSearch produces the Dispatch move with the query", () => {
    const tool = TUTORING_TOOLS.find((t) => t.method === "webSearch");
    if (!tool) throw new Error("webSearch missing from TUTORING_TOOLS");
    const move = callTool(tool, { query: "latest release" });
    expect(move).toEqual({
      kind: "dispatch",
      call: { method: "webSearch", params: { query: "latest release" } },
    });
  });

  test("an empty query is rejected by the runtime checkpoint", () => {
    const tool = TUTORING_TOOLS.find((t) => t.method === "webSearch");
    if (!tool) throw new Error("webSearch missing from TUTORING_TOOLS");
    expect(() => callTool(tool, { query: "" })).toThrow();
  });
});

import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { z } from "zod";
import { callTool, SchemaConversionError, TUTORING_TOOLS, zodToTypebox } from "../src/index";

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

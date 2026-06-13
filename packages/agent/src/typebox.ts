import { type TSchema, Type } from "typebox";
import { z } from "zod";

// The schema-conversion seam (ADR-0002, ADR-0017): pi's tool parameters are typebox, ours are
// Zod. This module is the *only* place the two type systems meet — "convert at the seam only,
// nowhere else". It converts a tutoring tool's Zod parameter schema into the typebox TSchema pi
// needs to advertise the tool to the model, and it is a *checkpoint*, not a cast: a Zod shape it
// cannot faithfully represent throws here, loudly, rather than emitting a lossy schema the model
// would then mis-fill. The reverse direction — validating the model's tool-call arguments — stays
// Zod-side in the tool's execute (zodToTypebox is structure-only; the Zod schema remains the
// source of truth for runtime validation), so a payload pi's typebox would wave through is still
// rejected by the Zod parse before any Dispatch move is emitted.

// A Zod shape the converter does not handle. Distinct from a Zod parse failure (bad data) and
// from a Refusal (a Registrar decision): this is a *tool-authoring* error — a parameter schema
// using a construct the seam refuses to translate — and it must surface at definition time, not
// silently degrade the advertised schema.
export class SchemaConversionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaConversionError";
  }
}

// Convert one Zod schema to its typebox equivalent. Covers exactly the constructs the tutoring
// tools use — string, number, boolean, enum, array, nullable, optional, and nested objects —
// and refuses anything else so an unsupported field can never reach the model as a silently
// wrong schema. `description` propagates so the model sees the same field docs both type systems
// would carry.
export function zodToTypebox(schema: z.ZodTypeAny): TSchema {
  const description = schema.description;
  const withDesc = (t: TSchema): TSchema => (description ? { ...t, description } : t);

  if (schema instanceof z.ZodString) return withDesc(Type.String());
  if (schema instanceof z.ZodNumber) {
    return withDesc(schema.isInt ? Type.Integer() : Type.Number());
  }
  if (schema instanceof z.ZodBoolean) return withDesc(Type.Boolean());
  if (schema instanceof z.ZodUnknown || schema instanceof z.ZodAny) return withDesc(Type.Unknown());

  if (schema instanceof z.ZodEnum) {
    const values = schema.options as string[];
    return withDesc(Type.Union(values.map((v) => Type.Literal(v))));
  }
  if (schema instanceof z.ZodLiteral) {
    return withDesc(Type.Literal(schema.value as string | number | boolean));
  }

  if (schema instanceof z.ZodArray) {
    return withDesc(Type.Array(zodToTypebox(schema.element as z.ZodTypeAny)));
  }

  if (schema instanceof z.ZodOptional) {
    return Type.Optional(zodToTypebox(schema.unwrap() as z.ZodTypeAny));
  }
  if (schema instanceof z.ZodNullable) {
    return withDesc(Type.Union([zodToTypebox(schema.unwrap() as z.ZodTypeAny), Type.Null()]));
  }

  // Discriminated and plain unions both surface their variants as `.options`. typebox has no
  // discriminator concept, so both map to a typebox Union — the structure the model needs to see
  // the alternatives; the discriminant stays a literal field inside each variant. The Zod schema
  // remains the runtime checkpoint, so the discriminated parse still gates the actual move.
  if (schema instanceof z.ZodDiscriminatedUnion || schema instanceof z.ZodUnion) {
    const options = schema.options as z.ZodTypeAny[];
    return withDesc(Type.Union(options.map((o) => zodToTypebox(o))));
  }

  if (schema instanceof z.ZodObject) {
    const shape = (schema as z.ZodObject<z.ZodRawShape>).shape;
    const props: Record<string, TSchema> = {};
    for (const key of Object.keys(shape)) {
      props[key] = zodToTypebox(shape[key] as z.ZodTypeAny);
    }
    return withDesc(Type.Object(props));
  }

  if (schema instanceof z.ZodRecord) {
    return withDesc(Type.Record(Type.String(), zodToTypebox(schema.valueType as z.ZodTypeAny)));
  }

  throw new SchemaConversionError(
    `unsupported Zod schema at the typebox seam: ${schema.constructor.name}. ` +
      `The conversion seam is a checkpoint, not a cast — add explicit support rather than ` +
      `emitting a lossy schema to the model.`,
  );
}

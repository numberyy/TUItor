// Generated-component props accident-check (mount-props deepening, live finding): a stored
// component rendered a blue "undefined" to the learner because the mount's props were missing a
// field the component's own code prints raw. Prefab props are validated at the mount boundary
// against their Zod schemas (PREFAB_PROPS_SCHEMAS); a Generated Component's props had NO
// daemon-side check — the manifest's propsSchema is JSON Schema carried as data, not Zod source
// (ADR-0007), so nothing ever parsed the mount's props against it and the first place bad props
// met the component was the learner's screen.
//
// This closes that gap MECHANICALLY, with no new dependency: the checker understands exactly the
// JSON-Schema subset every manifest in this codebase actually writes —
//
//   { type: "object", properties: { <key>: { type: <primitive> } }, required: [<key>, …] }
//
// and reports the two accident shapes behind the live bug: a REQUIRED prop that is missing, and a
// declared prop present with the WRONG primitive type (string / number|integer / boolean / array /
// object). Anything beyond the subset passes UNCHECKED — a nested object's inner shape, a union
// `type` array, enums, $ref, additionalProperties, a schema whose top level is not
// `type:"object"`. That is deliberate: this is accident prevention for the exact live failure,
// NEVER a validator and NEVER a security boundary (the boundary is human review, ADR-0006/0019 —
// a malicious component lies in its own manifest anyway; an honest one is saved from mounting
// with props its render prints as "undefined").

// One violated field: the offending key, the shape the manifest declares, and a ready sentence,
// so the mount Refusal can name exactly what to fix (Refusals steer, they never just block).
export type PropsProblem = { field: string; expected: string; problem: string };

// The five primitive shapes the subset checks ("integer" folds into "number": a JSON integer is a
// JS number at this altitude, and flagging `title: 3` against `type:"integer"` is the same
// accident as against `type:"number"` — fractional-ness is beyond the subset).
type Primitive = "string" | "number" | "boolean" | "array" | "object";

function declaredType(decl: unknown): Primitive | undefined {
  const t = (decl as { type?: unknown } | undefined)?.type;
  if (t === "integer") return "number";
  return t === "string" || t === "number" || t === "boolean" || t === "array" || t === "object"
    ? t
    : undefined; // union arrays, missing type, exotic types: beyond the subset — unchecked
}

function matches(expected: Primitive, value: unknown): boolean {
  if (expected === "array") return Array.isArray(value);
  if (expected === "object")
    return typeof value === "object" && value !== null && !Array.isArray(value);
  return typeof value === expected;
}

function actualType(value: unknown): string {
  return Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
}

// The subset check itself. Returns every violated field (never throws, never short-circuits) so
// one Refusal names the complete fix list instead of one field per refused mount. A schema outside
// the subset returns [] — pass, per the contract above.
export function propsSchemaProblems(
  propsSchema: Record<string, unknown>,
  props: Record<string, unknown>,
): PropsProblem[] {
  const problems: PropsProblem[] = [];
  if (propsSchema.type !== "object") return problems; // beyond the subset — pass unchecked
  const rawProps = propsSchema.properties;
  const properties: Record<string, unknown> =
    typeof rawProps === "object" && rawProps !== null && !Array.isArray(rawProps)
      ? (rawProps as Record<string, unknown>)
      : {};
  const required = Array.isArray(propsSchema.required) ? propsSchema.required : [];
  // Missing required props — the exact live bug (`undefined` printed raw by the component).
  // `=== undefined` covers both an absent key and an explicit undefined: either way the
  // component's read prints "undefined".
  for (const key of required) {
    if (typeof key !== "string") continue; // malformed required entry — beyond the subset
    if (props[key] === undefined) {
      const expected = declaredType(properties[key]) ?? "a value";
      problems.push({
        field: key,
        expected,
        problem: `missing required prop "${key}" (expected ${expected})`,
      });
    }
  }
  // Declared props present with the wrong primitive type. Absence is the required loop's concern
  // (an optional prop may simply be omitted); a declaration without a recognized primitive `type`
  // is beyond the subset and passes.
  for (const [key, decl] of Object.entries(properties)) {
    const value = props[key];
    if (value === undefined) continue;
    const expected = declaredType(decl);
    if (expected === undefined || matches(expected, value)) continue;
    problems.push({
      field: key,
      expected,
      problem: `prop "${key}" has the wrong type (expected ${expected}, got ${actualType(value)})`,
    });
  }
  return problems;
}

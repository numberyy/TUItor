import { describe, expect, test } from "bun:test";
import type { DispatchResponse, Manifest } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { propsSchemaProblems } from "../src/props-check";
import { req } from "./helpers";

// Generated-component props accident-check at the mount boundary (live finding: a stored component
// rendered a blue "undefined" — the mount's props were missing a field the component's own code
// prints raw). Prefab props are validated at mount; these tests pin the generated-component side:
// the mount route checks the artifact's props against the STORED manifest's propsSchema (or the
// inline artifact's own manifest), refusing on a missing required prop or a wrong primitive type,
// and passing everything beyond the mechanical JSON-Schema subset. Accident prevention, never a
// security claim — a manifest can lie; the boundary stays human review (ADR-0006/0019).
//
// Mutation checks — each pass/refusal pair below kills a specific bad mutation of the checker:
//   - delete the required loop            → "missing required prop" refusal tests fail
//   - delete the type loop                → "wrong type" refusal tests fail
//   - make the checker RECURSE into decls → the nested-inner-shape PASS test fails
//   - check union/exotic `type` decls     → the union-type PASS test fails
//   - treat a non-object top level as {}  → the beyond-subset PASS tests fail
//   - invert/over-broaden the refusal     → the valid-props and no-manifest PASS mounts fail

const SUBSET_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    data: { type: "array" },
    labeled: { type: "boolean" },
    scale: { type: "number" },
    config: { type: "object" },
  },
  required: ["title", "data"],
};

const GOOD_PROPS = {
  title: "throughput",
  data: [1, 2, 3],
  labeled: true,
  scale: 2,
  config: { unit: "ms" },
};

describe("propsSchemaProblems — the mechanical subset checker", () => {
  test("schema-conforming props produce no problems", () => {
    expect(propsSchemaProblems(SUBSET_SCHEMA, GOOD_PROPS)).toEqual([]);
  });

  test("a missing required prop is reported with its declared shape (the live 'undefined' bug)", () => {
    const { data: _data, ...withoutData } = GOOD_PROPS;
    const problems = propsSchemaProblems(SUBSET_SCHEMA, withoutData);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.field).toBe("data");
    expect(problems[0]?.expected).toBe("array");
    expect(problems[0]?.problem).toContain('missing required prop "data"');
  });

  test("an explicit undefined counts as missing — the component's read still prints 'undefined'", () => {
    const problems = propsSchemaProblems(SUBSET_SCHEMA, { ...GOOD_PROPS, title: undefined });
    expect(problems.map((p) => p.field)).toEqual(["title"]);
  });

  test("every wrong primitive type is reported, all fields in one pass (no short-circuit)", () => {
    const problems = propsSchemaProblems(SUBSET_SCHEMA, {
      title: 42, // number, not string
      data: { not: "an array" }, // object, not array
      labeled: "yes", // string, not boolean
      scale: "big", // string, not number
      config: [1, 2], // array, not object
    });
    expect(problems.map((p) => p.field).sort()).toEqual([
      "config",
      "data",
      "labeled",
      "scale",
      "title",
    ]);
    const title = problems.find((p) => p.field === "title");
    expect(title?.problem).toContain("expected string, got number");
    const config = problems.find((p) => p.field === "config");
    expect(config?.problem).toContain("expected object, got array");
  });

  test("null is never a stand-in: not a string, not an object (typeof-null accident)", () => {
    const problems = propsSchemaProblems(SUBSET_SCHEMA, {
      ...GOOD_PROPS,
      title: null,
      config: null,
    });
    expect(problems.map((p) => p.field).sort()).toEqual(["config", "title"]);
    expect(problems[0]?.problem).toContain("got null");
  });

  test("'integer' folds into the number check", () => {
    const schema = {
      type: "object",
      properties: { count: { type: "integer" } },
      required: ["count"],
    };
    expect(propsSchemaProblems(schema, { count: 3 })).toEqual([]);
    const problems = propsSchemaProblems(schema, { count: "3" });
    expect(problems[0]?.problem).toContain("expected number, got string");
  });

  // Beyond-subset shapes PASS unchecked — accident prevention only; a checker mutated to validate
  // these would fail here (see the mutation-check list at the top).
  test("a nested object's INNER shape is beyond the subset — a wrong inner field still passes", () => {
    const schema = {
      type: "object",
      properties: {
        config: { type: "object", properties: { unit: { type: "string" } }, required: ["unit"] },
      },
      required: ["config"],
    };
    // `config` IS an object (the subset's whole claim); its missing/mistyped inner `unit` is not checked.
    expect(propsSchemaProblems(schema, { config: { unit: 7 } })).toEqual([]);
    expect(propsSchemaProblems(schema, { config: {} })).toEqual([]);
  });

  test("a union `type` array on a declared prop is beyond the subset — passes unchecked", () => {
    const schema = {
      type: "object",
      properties: { label: { type: ["string", "null"] } },
      required: ["label"],
    };
    expect(propsSchemaProblems(schema, { label: 42 })).toEqual([]);
  });

  test("a top level that is not type:'object' is beyond the subset — passes unchecked", () => {
    expect(propsSchemaProblems({}, { anything: 1 })).toEqual([]);
    expect(propsSchemaProblems({ type: "array" }, { anything: 1 })).toEqual([]);
  });

  test("a bare { type: 'object' } (no properties/required — old rows) constrains nothing", () => {
    expect(propsSchemaProblems({ type: "object" }, { free: "form" })).toEqual([]);
  });
});

// --- The mount route wiring: the checker runs at the mount boundary against the STORED manifest
// (name-only mounts) or the artifact's own manifest (inline-source mounts), and refuses with a
// Refusal naming the offending fields — before the Canvas ever sees the artifact.

function mk() {
  const db = openDb(":memory:");
  const d = new Dispatch(db, undefined, {});
  const reg = new Registrar(db, () => 1);
  reg.openTrack("t", "Rust", "s", false);
  reg.openSession("s", "t", false);
  return { db, d };
}

function manifestWith(propsSchema: Record<string, unknown>): Manifest {
  return {
    manifestVersion: 1,
    name: "chart",
    version: "1.0.0",
    description: "a small bar chart",
    propsSchema,
    events: [],
    capabilities: ["none"],
    provenance: { sessionId: "s", tainted: false },
  };
}

const SOURCE = `import { BoxRenderable } from "@opentui/core";\nexport default ({ container, ctx }) => container.add(new BoxRenderable(ctx, {}));`;

function ok(r: DispatchResponse): unknown {
  expect(r.result.outcome).toBe("ok");
  if (r.result.outcome !== "ok") throw new Error("expected ok");
  return r.result.value;
}
function refusal(r: DispatchResponse) {
  expect(r.result.outcome).toBe("refusal");
  if (r.result.outcome !== "refusal") throw new Error("expected refusal");
  return r.result.refusal;
}

function generate(d: Dispatch, propsSchema: Record<string, unknown>) {
  ok(
    d.handle(
      req(
        "generateComponent",
        { source: SOURCE, manifest: manifestWith(propsSchema) },
        10,
        "g0",
        "s",
      ),
    ),
  );
}

const BY_NAME = { kind: "generated_component" as const, name: "chart", version: "1.0.0" };

describe("mount — generated-component props checked against the STORED manifest", () => {
  test("a name-only mount missing a required prop is Refused, naming the field and expected shape", () => {
    const { d } = mk();
    generate(d, SUBSET_SCHEMA);
    const r = refusal(
      d.handle(
        req(
          "mount",
          { handle: "h", artifact: { ...BY_NAME, props: { title: "throughput" } } }, // no `data`
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain('missing required prop "data"');
    expect(r.reason).toContain("array");
    expect(r.reason).toContain("chart@1.0.0");
    // The refused mount never reached the Canvas.
    const snap = ok(d.handle(req("snapshot", {}, 12, "c2", "s"))) as { mounts: unknown[] };
    expect(snap.mounts).toHaveLength(0);
  });

  // Review finding: a name-only mount could RIDE a weakened manifest (MountArtifact.manifest is
  // optional and independent of source) — `artifact.manifest ?? stored.manifest` would honor it and
  // the props check would verify against the weak schema. The attach substitutes the STORED manifest
  // unconditionally, so the rider is ignored. Mutation-check: restore the `??` and this goes GREEN
  // through the weak schema → the refusal assertion RED.
  test("a name-only mount CANNOT weaken the check by riding its own manifest — the STORED schema wins", () => {
    const { d } = mk();
    generate(d, SUBSET_SCHEMA);
    const weak = manifestWith({ type: "object", properties: {}, required: [] }); // constrains nothing
    const r = refusal(
      d.handle(
        req(
          "mount",
          // Missing required `data`, with a rider manifest whose schema would wave it through.
          { handle: "h", artifact: { ...BY_NAME, manifest: weak, props: { title: "t" } } },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain('missing required prop "data"');
  });

  test("a name-only mount with a wrong-typed declared prop is Refused, naming expected vs got", () => {
    const { d } = mk();
    generate(d, SUBSET_SCHEMA);
    const r = refusal(
      d.handle(
        req(
          "mount",
          { handle: "h", artifact: { ...BY_NAME, props: { ...GOOD_PROPS, title: 42 } } },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.reason).toContain('prop "title" has the wrong type (expected string, got number)');
  });

  test("a name-only mount with NO props at all is Refused when the schema requires fields — the exact live bug", () => {
    const { d } = mk();
    generate(d, SUBSET_SCHEMA);
    const r = refusal(d.handle(req("mount", { handle: "h", artifact: BY_NAME }, 11, "c1", "s")));
    expect(r.reason).toContain('missing required prop "title"');
    expect(r.reason).toContain('missing required prop "data"');
  });

  test("schema-conforming props mount (pass path)", () => {
    const { d } = mk();
    generate(d, SUBSET_SCHEMA);
    ok(
      d.handle(
        req("mount", { handle: "h", artifact: { ...BY_NAME, props: GOOD_PROPS } }, 11, "c1", "s"),
      ),
    );
    const snap = ok(d.handle(req("snapshot", {}, 12, "c2", "s"))) as { mounts: unknown[] };
    expect(snap.mounts).toHaveLength(1);
  });

  test("a stored schema beyond the subset passes unchecked (nested inner shape never refuses)", () => {
    const { d } = mk();
    generate(d, {
      type: "object",
      properties: {
        config: { type: "object", properties: { unit: { type: "string" } }, required: ["unit"] },
      },
      required: ["config"],
    });
    // `config.unit` is wrong inside — beyond the subset, so the mount passes; the comment in
    // props-check.ts owns this contract (accident prevention, not validation).
    ok(
      d.handle(
        req(
          "mount",
          { handle: "h", artifact: { ...BY_NAME, props: { config: { unit: 7 } } } },
          11,
          "c1",
          "s",
        ),
      ),
    );
  });
});

describe("mount — inline-source generated components", () => {
  test("an inline mount carrying a manifest is checked against THAT manifest", () => {
    const { d } = mk();
    const r = refusal(
      d.handle(
        req(
          "mount",
          {
            handle: "h",
            artifact: {
              kind: "generated_component",
              name: "inline",
              version: "0.0.1",
              source: SOURCE,
              manifest: { ...manifestWith(SUBSET_SCHEMA), name: "inline", version: "0.0.1" },
              props: { title: "t" }, // no `data`
            },
          },
          10,
          "c0",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain('missing required prop "data"');
  });

  test("props present but no manifest anywhere → pass (old rows / additive contract)", () => {
    const { d } = mk();
    ok(
      d.handle(
        req(
          "mount",
          {
            handle: "h",
            artifact: {
              kind: "generated_component",
              name: "inline",
              version: "0.0.1",
              source: SOURCE,
              props: { anything: "goes" },
            },
          },
          10,
          "c0",
          "s",
        ),
      ),
    );
  });
});

import { describe, expect, test } from "bun:test";
import { type Signal, Signal as SignalSchema } from "@tuitor/schemas";

// Signal catalog depth (plans/10). The catalog is the property-test alphabet, so every variant
// gets a parse case AND a reject case (mutated kind, missing required field), plus the
// context-is-a-field and outcome-union boundaries. The version rides the Dispatch envelope, not
// the Signal body — the envelope-version reject lives in dispatch.test.ts; here we prove the
// closed union refuses anything outside the catalog.

// One canonical, valid instance of every catalog member, so a reviewer reads the alphabet here.
const VALID: Record<Signal["kind"], Signal> = {
  attempted: {
    kind: "attempted",
    item: "i1",
    activity: "a1",
    response: "B",
    outcome: { adapter: "deterministic", correct: true },
    hintsUsed: 0,
    context: "lesson",
  },
  hint_taken: { kind: "hint_taken", item: "i1", activity: "a1", level: 2 },
  revealed: { kind: "revealed", item: "i1", learnerInitiated: true },
  item_ratified: { kind: "item_ratified", item: "i1", decision: { verdict: "kept" } },
  syllabus_ratified: { kind: "syllabus_ratified", track: "t1", approved: ["c1", "c2"] },
  syllabus_progressed: {
    kind: "syllabus_progressed",
    track: "t1",
    concept: "c1",
    status: "in_progress",
  },
  exit_ticket_completed: { kind: "exit_ticket_completed", session: "s1", items: ["i1", "i2"] },
};

describe("Signal catalog — every variant parses and round-trips", () => {
  for (const [kind, signal] of Object.entries(VALID)) {
    test(`${kind} parses and round-trips`, () => {
      expect(SignalSchema.parse(signal)).toEqual(signal);
    });
  }
});

describe("Signal catalog — a mutated kind on every variant is refused", () => {
  for (const [kind, signal] of Object.entries(VALID)) {
    test(`${kind} with an unknown kind fails parse`, () => {
      // Swapping kind to a non-member must refuse: the union is closed (plans/10).
      const mutated = { ...signal, kind: `${kind}_v2` };
      expect(SignalSchema.safeParse(mutated).success).toBe(false);
    });
  }

  test("a wholly unknown kind is refused (the loaded_source non-Signal)", () => {
    // Ingestion/taint facts are NOT Signals (plans/10) — the Registrar records what the learner
    // did, not what the session loaded.
    expect(SignalSchema.safeParse({ kind: "loaded_source", item: "x" }).success).toBe(false);
  });

  test("a missing kind discriminator is refused", () => {
    expect(SignalSchema.safeParse({ item: "i1", activity: "a1" }).success).toBe(false);
  });
});

describe("Signal catalog — a missing required field on every variant is refused", () => {
  const omitOne: Record<Signal["kind"], string> = {
    attempted: "outcome",
    hint_taken: "level",
    revealed: "learnerInitiated",
    item_ratified: "decision",
    syllabus_ratified: "approved",
    syllabus_progressed: "concept",
    exit_ticket_completed: "items",
  };
  for (const [kind, field] of Object.entries(omitOne)) {
    test(`${kind} without ${field} fails parse`, () => {
      const { [field]: _dropped, ...rest } = VALID[kind as Signal["kind"]] as Record<
        string,
        unknown
      >;
      expect(SignalSchema.safeParse(rest).success).toBe(false);
    });
  }
});

describe("attempted — context is a field, never a new Signal (plans/10)", () => {
  for (const context of ["lesson", "review", "gate", "exit_ticket"] as const) {
    test(`an attempt in ${context} context is still 'attempted'`, () => {
      const s = { ...VALID.attempted, context };
      expect(SignalSchema.parse(s).kind).toBe("attempted");
    });
  }

  test("an unknown context value is refused", () => {
    expect(SignalSchema.safeParse({ ...VALID.attempted, context: "homework" }).success).toBe(false);
  });
});

describe("attempted — the outcome union binds one Grader adapter (plans/08)", () => {
  test("deterministic, self_asserted, and judged outcomes each parse", () => {
    const det = { ...VALID.attempted, outcome: { adapter: "deterministic", correct: false } };
    const self = {
      ...VALID.attempted,
      outcome: { adapter: "self_asserted", selfGrade: "good" },
    };
    const judged = {
      ...VALID.attempted,
      outcome: { adapter: "judged", report: { fsrsGrade: "again", confidence: 0.3 } },
    };
    expect(SignalSchema.safeParse(det).success).toBe(true);
    expect(SignalSchema.safeParse(self).success).toBe(true);
    expect(SignalSchema.safeParse(judged).success).toBe(true);
  });

  test("an unknown adapter is refused", () => {
    expect(
      SignalSchema.safeParse({ ...VALID.attempted, outcome: { adapter: "vibes" } }).success,
    ).toBe(false);
  });

  test("a self-grade outside the four ratings is refused", () => {
    expect(
      SignalSchema.safeParse({
        ...VALID.attempted,
        outcome: { adapter: "self_asserted", selfGrade: "maybe" },
      }).success,
    ).toBe(false);
  });

  test("hintsUsed must be a non-negative integer", () => {
    expect(SignalSchema.safeParse({ ...VALID.attempted, hintsUsed: -1 }).success).toBe(false);
    expect(SignalSchema.safeParse({ ...VALID.attempted, hintsUsed: 1.5 }).success).toBe(false);
  });

  test("latency is optional and, when present, a non-negative integer", () => {
    expect(SignalSchema.safeParse({ ...VALID.attempted, latencyMs: 0 }).success).toBe(true);
    expect(SignalSchema.safeParse({ ...VALID.attempted, latencyMs: -1 }).success).toBe(false);
  });
});

describe("hint_taken — level is bounded 1..3 (the pre-authored ladder)", () => {
  for (const level of [1, 2, 3]) {
    test(`level ${level} parses`, () => {
      expect(SignalSchema.safeParse({ ...VALID.hint_taken, level }).success).toBe(true);
    });
  }
  test("level 0 (one below the floor) is refused", () => {
    expect(SignalSchema.safeParse({ ...VALID.hint_taken, level: 0 }).success).toBe(false);
  });
  test("level 4 (one above the ceiling) is refused", () => {
    expect(SignalSchema.safeParse({ ...VALID.hint_taken, level: 4 }).success).toBe(false);
  });
});

describe("item_ratified — the verdict is a closed discriminated union", () => {
  test("kept and dropped need no diff", () => {
    expect(
      SignalSchema.safeParse({ ...VALID.item_ratified, decision: { verdict: "kept" } }).success,
    ).toBe(true);
    expect(
      SignalSchema.safeParse({ ...VALID.item_ratified, decision: { verdict: "dropped" } }).success,
    ).toBe(true);
  });

  test("edited carries a diff, and is refused without one", () => {
    expect(
      SignalSchema.safeParse({
        ...VALID.item_ratified,
        decision: { verdict: "edited", diff: "- a\n+ b" },
      }).success,
    ).toBe(true);
    expect(
      SignalSchema.safeParse({ ...VALID.item_ratified, decision: { verdict: "edited" } }).success,
    ).toBe(false);
  });

  test("an unknown verdict is refused", () => {
    expect(
      SignalSchema.safeParse({ ...VALID.item_ratified, decision: { verdict: "maybe" } }).success,
    ).toBe(false);
  });
});

describe("syllabus_progressed — status is the three lifecycle states", () => {
  for (const status of ["untouched", "in_progress", "done"] as const) {
    test(`${status} parses`, () => {
      expect(SignalSchema.safeParse({ ...VALID.syllabus_progressed, status }).success).toBe(true);
    });
  }
  test("an unknown status is refused", () => {
    expect(
      SignalSchema.safeParse({ ...VALID.syllabus_progressed, status: "started" }).success,
    ).toBe(false);
  });
});

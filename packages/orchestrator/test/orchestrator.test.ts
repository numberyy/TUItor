import { describe, expect, test } from "bun:test";
import { planTurnGuidance, verifyQuotedEvidence } from "../src/index";

const PLAN = [
  { id: "kv-layout", label: "KV cache layout" },
  { id: "paged-blocks", label: "Paged blocks", dependsOn: ["kv-layout"] },
  { id: "block-table", label: "Block table", dependsOn: ["paged-blocks"] },
  { id: "prefix-cow", label: "Prefix sharing CoW", dependsOn: ["block-table"] },
];

describe("planTurnGuidance", () => {
  test("start phase calibrates warmly with TEACH_FIRST instead of a cold placement quiz", () => {
    const g = planTurnGuidance({
      phase: "start",
      targetLevel: 4,
      plan: [],
      concepts: [],
      recent: [],
      preferences: [],
      anchors: [
        { id: "a1", domain: "OS", summary: "knows virtual memory page tables", updatedAtMs: 1 },
      ],
      pendingNotes: [],
      hasOpenCheck: false,
      retestDue: false,
    });
    expect(g.posture).toBe("calibrate");
    expect(g.allowPureTeach).toBe(true);
    expect(g.suggestVisual).toBe(true);
    expect(g.instructions.join(" ")).toContain("TEACH_FIRST");
    expect(g.instructions.join(" ")).toContain("background anchors");
  });

  test("Expertise-Reversal posture adapts from teach_first (L0) -> scaffolded (L1-2) -> challenge (L3-4) -> teach_back (L5)", () => {
    const make = (level: number, provisional?: number) =>
      planTurnGuidance({
        phase: "teach",
        targetLevel: 5,
        plan: PLAN,
        concepts: [
          {
            id: "kv-layout",
            label: "KV cache layout",
            level,
            ...(provisional ? { provisional } : {}),
          },
          { id: "paged-blocks", label: "Paged blocks", level: 5 },
          { id: "block-table", label: "Block table", level: 5 },
          { id: "prefix-cow", label: "Prefix sharing CoW", level: 5 },
        ],
        recent: [],
        preferences: [],
        anchors: [],
        pendingNotes: [],
        hasOpenCheck: false,
        retestDue: false,
      });

    expect(make(0).posture).toBe("teach_first");
    expect(make(1).posture).toBe("scaffolded");
    expect(make(2).posture).toBe("scaffolded");
    expect(make(0, 3).posture).toBe("challenge"); // provisional 3? skips basics immediately!
    expect(make(3).posture).toBe("challenge");
    expect(make(4).posture).toBe("challenge");
    expect(make(5).posture).toBe("teach_back");
  });

  test("prerequisite diagnosis routes back to a shaky dependsOn prerequisite after a miss", () => {
    const g = planTurnGuidance({
      phase: "teach",
      targetLevel: 4,
      plan: PLAN,
      concepts: [
        { id: "kv-layout", label: "KV cache layout", level: 0 },
        { id: "paged-blocks", label: "Paged blocks", level: 1 },
        { id: "block-table", label: "Block table", level: 0 },
        { id: "prefix-cow", label: "Prefix sharing CoW", level: 0 },
      ],
      recent: [
        {
          concept: "paged-blocks",
          targetLevel: 2,
          verdict: "wrong",
          explained: false,
          isPureTeach: false,
        },
      ],
      preferences: [{ id: "p1", scope: "global", rule: "teach me visually", createdAtMs: 1 }],
      anchors: [],
      pendingNotes: ["show me a block diagram"],
      hasOpenCheck: false,
      retestDue: false,
    });
    expect(g.prerequisiteRepair?.concept).toBe("kv-layout");
    expect(g.recommendedConcept).toBe("kv-layout");
    expect(g.suggestVisual).toBe(true);
    expect(g.instructions.join(" ")).toContain("show me a block diagram");
    expect(g.instructions.join(" ")).toContain("prefers visuals");
  });

  test("capstone phase offers optional synthesis without trapping the learner", () => {
    const g = planTurnGuidance({
      phase: "capstone",
      targetLevel: 4,
      plan: PLAN,
      concepts: PLAN.map((p) => ({ id: p.id, label: p.label, level: 4 })),
      recent: [],
      preferences: [],
      anchors: [],
      pendingNotes: [],
      hasOpenCheck: false,
      retestDue: false,
    });
    expect(g.posture).toBe("capstone");
    expect(g.allowPureTeach).toBe(true);
    expect(g.instructions.join(" ")).toContain("completeCourse");
  });
});

describe("verifyQuotedEvidence", () => {
  test("accepts exact substring and normalized case/punctuation variants", () => {
    expect(
      verifyQuotedEvidence(
        "It uses 3 blocks and wastes 15 slots in the final block.",
        "3 blocks and wastes 15 slots",
      ),
    ).toBe(true);
    expect(
      verifyQuotedEvidence(
        "KV cache stores past keys and values so decode avoids recomputing them.",
        "stores past keys and values",
      ),
    ).toBe(true);
  });

  test("rejects fabricated quotes not grounded in the learner's reply", () => {
    expect(
      verifyQuotedEvidence(
        "I think it doubles every layer",
        "block table maps logical blocks to physical GPU HBM frames",
      ),
    ).toBe(false);
    expect(verifyQuotedEvidence("not sure", "copy-on-write shares physical blocks")).toBe(false);
  });
});

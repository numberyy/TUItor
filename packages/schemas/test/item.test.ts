import { describe, expect, test } from "bun:test";
import { HintLadder, ITEM_VERSION, type Item, Item as ItemSchema } from "@tuitor/schemas";

// Item content schema depth (plans/11 §4). The load-bearing rule is the hint ladder: every
// review-eligible Item ships hints 1–3 at authoring time (the ratify card shows them; the hint
// button never waits on a model). All v0.1 Items are review-eligible, so the schema requires
// exactly levels 1, 2, 3 — no fewer, no more, no gaps. This file pins those refinement
// boundaries and the rest of the Item's required shape.

const GOOD_HINTS = [
  { level: 1 as const, text: "h1" },
  { level: 2 as const, text: "h2" },
  { level: 3 as const, text: "h3" },
];

function makeItem(overrides?: Partial<Item>): unknown {
  return {
    version: ITEM_VERSION,
    id: "i1",
    graderType: "deterministic",
    status: "proposed",
    prompt: "Which keyword borrows immutably?",
    body: { format: "mcq", options: ["&", "&mut", "move"], answerIndex: 0 },
    hints: GOOD_HINTS,
    artifactRef: { artifact: "prefab", name: "quiz", props: {} },
    conceptLinks: ["c1"],
    episodeAnchor: "a1",
    provenance: { sessionId: "s1", tainted: false },
    ...overrides,
  };
}

describe("Item — the full ladder parses; the version is pinned", () => {
  test("a review-eligible Item with hints 1–3 parses and round-trips", () => {
    const item = makeItem() as Item;
    expect(ItemSchema.parse(item)).toEqual(item);
  });

  test("the wrong schema version is refused", () => {
    expect(ItemSchema.safeParse(makeItem({ version: 2 as 1 })).success).toBe(false);
  });

  test("struggle-seeded metadata is optional and additive (an Item without it parses)", () => {
    const item = makeItem() as Item;
    expect(item.difficultyEstimate).toBeUndefined();
    expect(ItemSchema.parse(item).suggestedMisconceptions).toBeUndefined();
  });

  test("a struggled difficulty estimate + misconception tags round-trip as curriculum metadata", () => {
    const item = makeItem({
      difficultyEstimate: "struggled",
      suggestedMisconceptions: ["borrow_vs_move"],
    }) as Item;
    const parsed = ItemSchema.parse(item);
    expect(parsed.difficultyEstimate).toBe("struggled");
    expect(parsed.suggestedMisconceptions).toEqual(["borrow_vs_move"]);
  });

  test("only the two difficulty estimates are admitted (no numeric scale)", () => {
    expect(ItemSchema.safeParse(makeItem({ difficultyEstimate: "hard" as never })).success).toBe(
      false,
    );
  });
});

describe("HintLadder — the review-eligible refinement boundaries (plans/11 §4)", () => {
  test("an empty ladder is refused (a review-eligible Item without hints)", () => {
    expect(HintLadder.safeParse([]).success).toBe(false);
  });

  test("fewer than 3 levels is refused", () => {
    expect(HintLadder.safeParse([{ level: 1, text: "a" }]).success).toBe(false);
    expect(
      HintLadder.safeParse([
        { level: 1, text: "a" },
        { level: 2, text: "b" },
      ]).success,
    ).toBe(false);
  });

  test("exactly 3 distinct levels 1,2,3 is accepted (the floor and the ceiling)", () => {
    expect(HintLadder.safeParse(GOOD_HINTS).success).toBe(true);
  });

  test("more than 3 levels is refused (the ladder is exactly 1–3)", () => {
    expect(HintLadder.safeParse([...GOOD_HINTS, { level: 3, text: "extra" }]).success).toBe(false);
  });

  test("3 entries but a missing level (a gap) is refused by the refinement", () => {
    expect(
      HintLadder.safeParse([
        { level: 1, text: "a" },
        { level: 1, text: "dup" },
        { level: 2, text: "b" },
      ]).success,
    ).toBe(false);
  });

  test("a level outside 1..3 is refused", () => {
    expect(
      HintLadder.safeParse([
        { level: 0, text: "a" },
        { level: 1, text: "b" },
        { level: 2, text: "c" },
      ]).success,
    ).toBe(false);
  });

  test("an empty hint text is refused (a hint must say something)", () => {
    expect(
      HintLadder.safeParse([
        { level: 1, text: "" },
        { level: 2, text: "b" },
        { level: 3, text: "c" },
      ]).success,
    ).toBe(false);
  });

  test("an Item carrying a malformed ladder is refused at the Item boundary", () => {
    expect(ItemSchema.safeParse(makeItem({ hints: [] as unknown as Item["hints"] })).success).toBe(
      false,
    );
  });
});

describe("Item body — the type-specific discriminated union", () => {
  // Each body pairs with the graderType it is bound to (plans/11 §4): deterministic ↔
  // {mcq, cloze, code_task}, self_asserted ↔ flashcard, judged ↔ explain_back.
  const bodies: { name: string; graderType: Item["graderType"]; body: Item["body"] }[] = [
    {
      name: "mcq",
      graderType: "deterministic",
      body: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
    },
    {
      name: "cloze",
      graderType: "deterministic",
      body: { format: "cloze", text: "the ___ keyword", blanks: ["move"] },
    },
    {
      name: "code_task",
      graderType: "deterministic",
      body: { format: "code_task", executionCheck: "assert(x == 1)" },
    },
    {
      name: "flashcard",
      graderType: "self_asserted",
      body: { format: "flashcard", back: "the answer" },
    },
    {
      name: "explain_back",
      graderType: "judged",
      body: { format: "explain_back", rubric: "mentions ownership" },
    },
  ];
  for (const { name, graderType, body } of bodies) {
    test(`${name} body parses with its bound graderType`, () => {
      expect(ItemSchema.safeParse(makeItem({ graderType, body })).success).toBe(true);
    });
  }

  test("graderType bound to body.format: an incoherent pairing is refused (plans/11 §4)", () => {
    // A judged Item with an MCQ body, or a deterministic Item with an explain_back rubric,
    // is not a real Item — the binding refuses it at the schema seam.
    expect(
      ItemSchema.safeParse(
        makeItem({
          graderType: "judged",
          body: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
        }),
      ).success,
    ).toBe(false);
    expect(
      ItemSchema.safeParse(
        makeItem({
          graderType: "deterministic",
          body: { format: "explain_back", rubric: "mentions ownership" },
        }),
      ).success,
    ).toBe(false);
    expect(
      ItemSchema.safeParse(
        makeItem({ graderType: "self_asserted", body: { format: "explain_back", rubric: "r" } }),
      ).success,
    ).toBe(false);
  });

  test("an mcq with fewer than 2 options is refused", () => {
    expect(
      ItemSchema.safeParse(
        makeItem({ body: { format: "mcq", options: ["a"], answerIndex: 0 } as Item["body"] }),
      ).success,
    ).toBe(false);
  });

  test("a cloze with no blanks is refused", () => {
    expect(
      ItemSchema.safeParse(
        makeItem({ body: { format: "cloze", text: "x", blanks: [] } as Item["body"] }),
      ).success,
    ).toBe(false);
  });

  test("an unknown body format is refused", () => {
    expect(
      ItemSchema.safeParse(makeItem({ body: { format: "essay" } as unknown as Item["body"] }))
        .success,
    ).toBe(false);
  });
});

describe("Item — required structural fields", () => {
  test("an Item must link at least one Concept", () => {
    expect(ItemSchema.safeParse(makeItem({ conceptLinks: [] })).success).toBe(false);
  });

  test("an empty prompt is refused", () => {
    expect(ItemSchema.safeParse(makeItem({ prompt: "" })).success).toBe(false);
  });

  test("an unknown status is refused", () => {
    expect(ItemSchema.safeParse(makeItem({ status: "archived" as Item["status"] })).success).toBe(
      false,
    );
  });

  test("an unknown artifactRef kind is refused", () => {
    expect(
      ItemSchema.safeParse(
        makeItem({ artifactRef: { artifact: "widget" } as unknown as Item["artifactRef"] }),
      ).success,
    ).toBe(false);
  });

  test("FSRS state is optional (a proposed Item has none) and round-trips when present", () => {
    const fsrs: Item["fsrs"] = {
      due: "2026-06-13T00:00:00.000Z",
      stability: 1,
      difficulty: 5,
      scheduledDays: 0,
      learningSteps: 0,
      reps: 0,
      lapses: 0,
      state: "new",
    };
    expect(ItemSchema.safeParse(makeItem({ fsrs })).success).toBe(true);
    expect(ItemSchema.safeParse(makeItem({ fsrs: undefined })).success).toBe(true);
  });
});

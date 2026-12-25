import { afterEach, beforeEach, expect, test } from "bun:test";
import { choice, Learner, type Reply, until } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const WIDE = { cols: 130, rows: 50 };

function told(n: number): string {
  const input = learner.requests[n - 1]?.body.input as { content: { text: string }[] }[];
  return input.at(-1)?.content[0]?.text ?? "";
}

test("PR 1 end-to-end: profile/knowledge CLI, teach-first blocks visual, in-place clarify/pivot, mid-flight steering, and rubric review", async () => {
  learner.signIn();

  // 1. Seed persistent learner preferences & background anchors via CLI.
  const addPref = await learner.output(["profile", "pref", "add", "Always teach visually first"]);
  expect(addPref.code).toBe(0);
  expect(addPref.text).toContain("saved preference");

  const addAnchor = await learner.output([
    "profile",
    "anchor",
    "add",
    "OS",
    "knows virtual memory page tables",
  ]);
  expect(addAnchor.code).toBe(0);
  expect(addAnchor.text).toContain("saved anchor");

  const profileOut = await learner.output(["profile"]);
  expect(profileOut.code).toBe(0);
  expect(profileOut.text).toContain("Always teach visually first");
  expect(profileOut.text).toContain("OS");
  expect(profileOut.text).toContain("knows virtual memory page tables");

  const kvPlan = [
    { id: "kv-reuse", label: "KV tensor reuse" },
    { id: "contiguous-waste", label: "Contiguous fragmentation", dependsOn: ["kv-reuse"] },
    { id: "paged-blocks", label: "Paged block table", dependsOn: ["contiguous-waste"] },
    { id: "prefix-sharing", label: "Copy-on-write prefixes", dependsOn: ["paged-blocks"] },
  ];

  const blocksDiagram = {
    kind: "blocks",
    caption: "Contiguous KV slab vs PagedAttention blocks",
    title: "KV Memory Layout",
    rows: [
      {
        label: "Contiguous",
        cells: [
          { text: "used (3 tok)", span: 2, tone: "good" },
          { text: "wasted reserved", span: 4, tone: "bad" },
        ],
      },
      {
        label: "Paged",
        cells: [
          { text: "B0", span: 1, tone: "accent" },
          { text: "B1", span: 1, tone: "accent" },
        ],
      },
    ],
    links: [{ fromRow: 0, fromCell: 0, toRow: 1, toCell: 0, label: "paged" }],
  };

  const pendingTurn = Promise.withResolvers<Reply>();

  learner.replies.push(
    // Turn 1: Pure Teach turn with explainPicture (`blocks`) — zero forced placement MCQ!
    {
      turn: {
        plan: kvPlan,
        explainConcept: "kv-reuse",
        explain:
          "Naive contiguous KV allocation pre-reserves max_seq_len per request, wasting most VRAM. PagedAttention splits KV into fixed blocks.",
        explainPicture: blocksDiagram,
        savePreference: { scope: "global", rule: "use concrete byte math" },
      },
    },
    // Turn 2: Constructive free check with locked rubric (held briefly to test mid-flight steering).
    pendingTurn.promise,
    // Turn 3: Learner asks a clarifying question on the open free check -> replyAction: "clarify" keeps it open!
    {
      turn: {
        replyAction: "clarify",
        explain: "Internal fragmentation is the unused tail inside the very last allocated block.",
      },
    },
    // Turn 4: Learner answers the still-open free check -> graded with code-verified quote + opens an MCQ!
    {
      turn: {
        grade: {
          verdict: "correct",
          evidence: {
            matched: ["distinguishes reserved tail from block granularity"],
            missing: [],
            quote: "only the final partial block wastes space",
          },
        },
        question: choice("contiguous-waste", "Which allocation avoids pre-reserving max_seq_len?", {
          targetLevel: 2,
          options: ["Paged fixed-size blocks", "One contiguous slab", "Static ring buffer"],
          answerIndex: 0,
        }),
      },
    },
    // Turn 5: Natural question on open MCQ (NO `?` prefix) -> answered in place without closing MCQ!
    {
      text: "Fixed-size blocks grow on demand as tokens arrive, instead of reserving max_seq_len upfront.",
    },
    // Turn 6: Unprompted free check on paged-blocks (answered right -> mints a rubric card!)
    {
      turn: {
        question: {
          concept: "paged-blocks",
          targetLevel: 3,
          form: "apply",
          kind: "free",
          text: "Trace block table lookup for token 37 with block_size=16.",
          rubric: ["computes logical block 2", "computes slot offset 5"],
          modelAnswer: "Logical block 37 // 16 = 2, offset 37 % 16 = 5.",
        },
      },
    },
    // Turn 7: Grades Turn 6 right (mints card!) and asks a check on prefix-sharing that learner pivots from.
    {
      turn: {
        grade: {
          verdict: "correct",
          evidence: {
            matched: ["computes logical block 2", "computes slot offset 5"],
            missing: [],
            quote: "logical block 2 and offset 5",
          },
        },
        question: {
          concept: "prefix-sharing",
          targetLevel: 3,
          form: "apply",
          kind: "free",
          text: "What happens to refcounts when two prompts diverge on token 128?",
          rubric: ["decrements shared block refcount", "copies block on write"],
          modelAnswer: "Copy-on-write allocates a new physical block for the diverging sequence.",
        },
      },
    },
    // Turn 8: replyAction: "pivot" dismisses Turn 7 without penalty and teaches prefix-sharing!
    {
      turn: {
        replyAction: "pivot",
        explainConcept: "prefix-sharing",
        explain:
          "Two prompts sharing a system prompt point their block tables at the same physical blocks.",
      },
    },
  );

  const lesson = learner.run(["learn", "KV cache and paged attention"], WIDE);

  // Verify Turn 1 pure teach + blocks explainPicture + saved preferences in sidebar!
  await lesson.shows(
    "Naive contiguous KV allocation pre-reserves max_seq_len",
    "Contiguous KV slab vs PagedAttention blocks",
    "Always teach visually first",
    "use concrete byte math",
  );
  // First prompt received the seeded preferences and OS anchor!
  expect(told(1)).toContain("Always teach visually first");
  expect(told(1)).toContain("knows virtual memory page tables");

  // Reply to the pure teach turn, then type a mid-flight steering note while Turn 2 thinks!
  lesson.say("Makes sense, quiz me on fragmentation.");
  await until("turn 2 request in flight", () => learner.requests.length === 2);
  lesson.say("also show concrete byte math");
  await lesson.shows("Queued for the tutor's next turn.");

  // Resolve Turn 2 with a rubric-locked free check.
  pendingTurn.resolve({
    turn: {
      question: {
        concept: "kv-reuse",
        targetLevel: 2,
        form: "explain",
        kind: "free",
        text: "Why does paged allocation cut KV memory waste compared to contiguous slabs?",
        rubric: [
          "distinguishes reserved tail from block granularity",
          "explains bounded waste of at most one block",
        ],
        modelAnswer: "Blocks allocate on demand so only the final partial block wastes space.",
      },
    },
  });
  await lesson.shows("Why does paged allocation cut KV memory waste");

  // Ask a clarifying question on the open free check -> replyAction: "clarify" keeps check open!
  lesson.say("wait what is internal fragmentation here?");
  await lesson.shows(
    "Internal fragmentation is the unused tail inside the very last allocated block.",
    "Why does paged allocation cut KV memory waste",
  );
  // Queued mid-flight note survived and reached Turn 3!
  expect(told(3)).toContain("also show concrete byte math");

  // Answer the still-open free check!
  lesson.say("Because blocks allocate on demand, so only the final partial block wastes space.");
  await lesson.shows(
    "✓ Right",
    "Which allocation avoids pre-reserving max_seq_len?",
    "A Paged fixed-size blocks",
  );

  // Ask a natural question directly on the open MCQ (NO `?` prefix, NO refusal!)
  lesson.say("wait why doesn't a slab shrink?");
  await lesson.shows(
    "❯ wait why doesn't a slab shrink?",
    "Fixed-size blocks grow on demand as tokens arrive",
  );
  // MCQ is still open -> pick A!
  lesson.say("A");
  await lesson.shows("✓ Right", "Trace block table lookup for token 37");

  // Answer Turn 6 unprompted -> mints a rubric-backed review card!
  lesson.say("37 // 16 gives logical block 2 and offset 5.");
  await lesson.shows("✓ Right", "What happens to refcounts when two prompts diverge");

  // Ask to pivot cleanly without penalty!
  lesson.say("skip that, just explain prefix sharing first");
  await lesson.shows("Copy-on-write prefixes · teach", "Two prompts sharing a system prompt");
  await lesson.quit();

  // Cross-course knowledge overview CLI reflects our progress!
  const knowledge = await learner.output(["knowledge"]);
  expect(knowledge.code).toBe(0);
  expect(knowledge.text).toContain("KV cache and paged attention");

  // Offline zero-token review shows ONLY the unprompted rubric card (prompted Turns 2 & 3 created
  // zero unearned cards!) and prints Grading criteria below Model answer!
  const beforeReview = learner.requests.length;
  const review = learner.run(["review"], { ...WIDE, daysLater: 30 });
  await review.shows("card 1 of 1", "Trace block table lookup for token 37");
  review.say("logical block 2, slot offset 5");
  await review.shows("Model answer", "Criteria", "computes logical block 2", "Were you right?");
  review.say("y");
  await review.shows("Review done: 1 of 1 right.");
  await review.quit();
  expect(learner.requests).toHaveLength(beforeReview);
}, 60_000);

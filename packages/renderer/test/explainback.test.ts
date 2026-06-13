import { expect, test } from "bun:test";
import { Manifest } from "@tuitor/schemas";
import { type ExplainBackProps, explainBackPrefab } from "../src/prefabs/explainback";
import { mountInteractive, ScriptedClient, settle, setupRenderer } from "./helpers";

// Explain-back widget tests (G-2; live-session loop design §3). The judge deferred a graded
// explain-back to the learner: its notes are shown beside a two-button self-grade, and the choice
// rides `judgeSelfGrade`. Golden frames prove the notes + both buttons render; the wiring tests
// prove the right method/params fire, that "missed it"/"got it" map to again/good, that the grade
// is single-flight, and that a Refusal (row already resolved) renders verbatim. No tokens, no socket.

const PROPS: ExplainBackProps = {
  verdictId: 7,
  prompt: "Explain what a closure captures.",
  response: "It captures the variables you use inside it.",
  notes: "Close — say it captures the surrounding environment, not just the variables by value.",
  misconceptions: ["capture_by_value"],
};

// F-MANIFEST: the manifest propsSchema must be internally consistent — every `required` field must
// exist in `properties`, and every real prop (response, misconceptions) must be listed. The old
// schema required `response` without declaring it and omitted `misconceptions` entirely. Mutation-
// check: drop `response` or `misconceptions` from properties and the first assertion goes RED.
test("the explain-back manifest propsSchema is consistent (required ⊆ properties; F-MANIFEST)", () => {
  expect(() => Manifest.parse(explainBackPrefab.manifest)).not.toThrow();
  const schema = explainBackPrefab.manifest.propsSchema as {
    properties: Record<string, unknown>;
    required: string[];
  };
  // No required field is missing from properties (the exact bug the finding names).
  for (const field of schema.required) {
    expect(Object.keys(schema.properties)).toContain(field);
  }
  // The full, real prop set is required — response and misconceptions are no longer absent.
  expect(schema.required).toEqual(["verdictId", "prompt", "response", "notes", "misconceptions"]);
  expect(Object.keys(schema.properties)).toContain("response");
  expect(Object.keys(schema.properties)).toContain("misconceptions");
});

const WIDTHS = [40, 80, 120] as const;

for (const width of WIDTHS) {
  test(`golden explain-back @ ${width} cols (notes shown, both buttons)`, async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, 16);
    try {
      const root = explainBackPrefab.mount({
        ctx: renderer,
        props: PROPS,
        client: new ScriptedClient(),
      });
      renderer.root.add(root);
      await renderOnce();
      const frame = captureCharFrame();
      expect(frame).toContain("judge:");
      // Both self-grade buttons are present; the labels can word-wrap at 40 cols, so assert on the
      // un-splittable markers "[1]" / "[2]" (the golden snapshot pins the full wrapped visual).
      expect(frame).toContain("[1]");
      expect(frame).toContain("[2]");
      expect(frame).toMatchSnapshot();
    } finally {
      renderer.destroy();
    }
  });
}

test('"missed it" ([1]) self-grades again through judgeSelfGrade with the verdict id', async () => {
  const client = new ScriptedClient([
    { method: "judgeSelfGrade", reply: { ok: { graded: true } } },
  ]);
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    explainBackPrefab,
    PROPS,
    client,
  );
  mockInput.pressKey("1");
  await settle();
  await renderOnce();
  const call = client.last("judgeSelfGrade");
  expect(call?.params).toEqual({ id: 7, selfGrade: "again" });
  expect(captureCharFrame()).toContain("graded: again");
  dispose();
});

test('"got it" ([2]) self-grades good through judgeSelfGrade', async () => {
  const client = new ScriptedClient([
    { method: "judgeSelfGrade", reply: { ok: { graded: true } } },
  ]);
  const { mockInput, dispose } = await mountInteractive(explainBackPrefab, PROPS, client);
  mockInput.pressKey("2");
  await settle();
  expect(client.last("judgeSelfGrade")?.params).toEqual({ id: 7, selfGrade: "good" });
  dispose();
});

test("the self-grade is single-flight — a double-press fires judgeSelfGrade exactly once", async () => {
  const client = new ScriptedClient([
    { method: "judgeSelfGrade", reply: { ok: { graded: true } } },
  ]);
  const { mockInput, dispose } = await mountInteractive(explainBackPrefab, PROPS, client);
  mockInput.pressKey("2");
  mockInput.pressKey("2");
  mockInput.pressKey("1");
  await settle();
  expect(client.count("judgeSelfGrade")).toBe(1);
  dispose();
});

test("a Refusal (row already resolved) renders verbatim, never throws", async () => {
  const client = new ScriptedClient([
    {
      method: "judgeSelfGrade",
      reply: {
        refusal: { refused: "judgeSelfGrade", reason: "row 7 already resolved", permitted: [] },
      },
    },
  ]);
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    explainBackPrefab,
    PROPS,
    client,
  );
  mockInput.pressKey("1");
  await settle();
  await renderOnce();
  expect(captureCharFrame()).toContain("already resolved");
  dispose();
});

test("a thrown Dispatch failure surfaces loudly on the status line, never wedges the widget", async () => {
  const client = new ScriptedClient([
    { method: "judgeSelfGrade", reply: { throws: "socket gone" } },
  ]);
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    explainBackPrefab,
    PROPS,
    client,
  );
  mockInput.pressKey("1");
  await settle();
  await renderOnce();
  expect(captureCharFrame()).toContain("action failed: socket gone");
  dispose();
});

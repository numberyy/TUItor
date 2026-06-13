import { expect, test } from "bun:test";
import type { Item } from "@tuitor/schemas";
import { exitTicketPrefab } from "../src/prefabs/exitticket";
import { flashcardPrefab } from "../src/prefabs/flashcard";
import { quizPrefab } from "../src/prefabs/quiz";
import { ratifyPrefab } from "../src/prefabs/ratify";
import {
  hintExhaustedRefusal,
  mountInteractive,
  revealRefusal,
  ScriptedClient,
  settle,
} from "./helpers";

// Interaction tests: a synthetic keypress must produce the correct emitted Dispatch call.
// The renderer never grades or decides pedagogy — it asks Dispatch — so these assert on the
// calls the Prefab makes, not on any internal verdict. No real terminal, no PTY.

const HINTS = [
  { level: 1, text: "first nudge" },
  { level: 2, text: "narrower" },
  { level: 3, text: "worked fragment" },
];

const QUIZ_MCQ = {
  item: "i1",
  activity: "a1",
  prompt: "Pass a String by value?",
  context: "lesson" as const,
  hints: HINTS,
  mode: { format: "mcq" as const, options: ["copied", "moved", "borrowed"], answerIndex: 1 },
};

test("quiz mcq: arrow then enter emits an attempted Signal with the chosen option", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(quizPrefab, QUIZ_MCQ, client);
  mockInput.pressArrow("down"); // select index 1 ("moved", the answer)
  mockInput.pressEnter();
  await settle();
  dispose();

  expect(client.count("record")).toBe(1);
  const signal = (client.last("record")?.params as { signal: Record<string, unknown> }).signal;
  expect(signal.kind).toBe("attempted");
  expect(signal.response).toBe("moved");
  expect(signal.outcome).toEqual({ adapter: "deterministic", correct: true });
  expect(signal.context).toBe("lesson");
});

test("quiz mcq: a wrong selection grades correct:false but still emits one attempt", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(quizPrefab, QUIZ_MCQ, client);
  mockInput.pressEnter(); // index 0 ("copied"), wrong
  await settle();
  dispose();

  const signal = (client.last("record")?.params as { signal: Record<string, unknown> }).signal;
  expect(signal.outcome).toEqual({ adapter: "deterministic", correct: false });
});

test("quiz short answer: Enter alone records NO attempt — free text is not auto-graded", async () => {
  // Free text is the judged path (plans/08) and is not mechanically checkable by the prefab; the
  // widget must never invent a grade (ADR-0012, the renderer-never-decides-pedagogy invariant).
  // Submitting only reveals the answer and opens the self-grade window — no Signal yet.
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(
    quizPrefab,
    {
      ...QUIZ_MCQ,
      item: "i2",
      mode: { format: "short" as const },
    },
    client,
  );
  await mockInput.typeText("copy");
  mockInput.pressEnter();
  await settle();
  dispose();

  expect(client.count("record")).toBe(0);
});

test("quiz short answer: the learner's self-grade is the honest outcome (carries the typed text)", async () => {
  // After submit, the learner self-grades on the two-button scale (plans/08 self-asserted →
  // again / good). [1] missed it → again; the outcome carries the learner's own verdict, never
  // a fabricated 'good'. The response is the text the learner actually typed.
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(
    quizPrefab,
    {
      ...QUIZ_MCQ,
      item: "i2",
      mode: { format: "short" as const },
    },
    client,
  );
  await mockInput.typeText("copy");
  mockInput.pressEnter(); // submit: reveal + open self-grade window, records nothing yet
  await settle();
  mockInput.pressKey("1"); // self-grade: missed it → again
  await settle();
  dispose();

  expect(client.count("record")).toBe(1);
  const signal = (client.last("record")?.params as { signal: Record<string, unknown> }).signal;
  expect(signal.kind).toBe("attempted");
  expect(signal.response).toBe("copy");
  expect(signal.outcome).toEqual({ adapter: "self_asserted", selfGrade: "again" });
});

test("quiz short answer: [2] got it self-grades good", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(
    quizPrefab,
    { ...QUIZ_MCQ, item: "i2", mode: { format: "short" as const } },
    client,
  );
  await mockInput.typeText("moved");
  mockInput.pressEnter();
  await settle();
  mockInput.pressKey("2"); // got it → good
  await settle();
  dispose();

  const signal = (client.last("record")?.params as { signal: Record<string, unknown> }).signal;
  expect(signal.outcome).toEqual({ adapter: "self_asserted", selfGrade: "good" });
});

test("quiz: a rejected Dispatch call surfaces loudly and never wedges the widget (busy released)", async () => {
  // A rejected call() (daemon dropped, socket error) must not be swallowed by the `void` at the
  // call site nor latch busy=true forever. The first submit throws: the widget shows the failure
  // and releases busy, so a retry still fires a fresh call (no permanent wedge, Signal not lost).
  let records = 0;
  const client = new ScriptedClient();
  const original = client.call.bind(client);
  client.call = async (call) => {
    if (call.method === "record") {
      records += 1;
      if (records === 1) throw new Error("daemon gone"); // first attempt fails
    }
    return original(call);
  };
  const { mockInput, captureCharFrame, renderOnce, dispose } = await mountInteractive(
    quizPrefab,
    QUIZ_MCQ,
    client,
  );
  mockInput.pressEnter(); // first submit: call() rejects
  await settle();
  await renderOnce();
  expect(captureCharFrame()).toContain("action failed: daemon gone");

  mockInput.pressEnter(); // retry: busy was released, so this fires a fresh record
  await settle();
  dispose();

  expect(records).toBe(2); // both attempts reached the client — never wedged after a failure
});

test("flashcard: flip then self-grade emits one self-asserted attempt", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(
    flashcardPrefab,
    {
      item: "i3",
      activity: "a1",
      front: "move?",
      back: "ownership transfers",
      context: "review" as const,
      hints: HINTS,
    },
    client,
  );
  mockInput.pressKey(" "); // flip (space → name "space")
  mockInput.pressKey("3"); // grade: good
  await settle();
  dispose();

  expect(client.count("record")).toBe(1);
  const signal = (client.last("record")?.params as { signal: Record<string, unknown> }).signal;
  expect(signal.outcome).toEqual({ adapter: "self_asserted", selfGrade: "good" });
  expect(signal.context).toBe("review");
});

test("ratify: [k] keep emits an item_ratified kept verdict", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(
    ratifyPrefab,
    {
      item: "i4",
      prompt: "Keep this card?",
      preview: "MCQ preview",
    },
    client,
  );
  mockInput.pressKey("k");
  await settle();
  dispose();

  const signal = (client.last("record")?.params as { signal: Record<string, unknown> }).signal;
  expect(signal).toEqual({ kind: "item_ratified", item: "i4", decision: { verdict: "kept" } });
});

test("ratify: [d] drop emits an item_ratified dropped verdict", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(
    ratifyPrefab,
    { item: "i5", prompt: "Keep?", preview: "p" },
    client,
  );
  mockInput.pressKey("d");
  await settle();
  dispose();
  const signal = (client.last("record")?.params as { signal: { decision: { verdict: string } } })
    .signal;
  expect(signal.decision.verdict).toBe("dropped");
});

// Edit no longer rides the record Signal (a diff cannot reconstruct an Item — finding). [e] opens
// the inline editor; ctrl-s reconstructs the FULL edited Item and sends it through the DIRECT
// ratify route. With no `full` Item the edit affordance degrades to a no-op (keep/drop still work).
test("ratify: [e] edit sends the full edited Item through the direct ratify route", async () => {
  const full: Item = {
    version: 1,
    id: "i6",
    graderType: "deterministic",
    status: "proposed",
    prompt: "Old prompt?",
    body: { format: "mcq", options: ["a", "b"], answerIndex: 0 },
    hints: [
      { level: 1, text: "h1" },
      { level: 2, text: "h2" },
      { level: 3, text: "h3" },
    ],
    artifactRef: { artifact: "prefab", name: "quiz", props: {} },
    conceptLinks: ["c1"],
    episodeAnchor: "moment:1",
    provenance: { sessionId: "s", tainted: false },
  };
  const client = new ScriptedClient([
    { method: "ratify", reply: { ok: { ...full, status: "ratified" } } },
  ]);
  const { mockInput, renderOnce, dispose } = await mountInteractive(
    ratifyPrefab,
    { item: "i6", prompt: "Old prompt?", preview: "p", full },
    client,
  );
  mockInput.pressKey("e");
  await settle();
  await renderOnce();
  mockInput.typeText(" edited");
  await settle();
  mockInput.pressKey("s", { ctrl: true });
  await settle();
  dispose();

  // No record Signal was emitted for the edit; the direct ratify route carried the full Item.
  expect(client.count("record")).toBe(0);
  const call = client.last("ratify");
  const params = call?.params as { item: string; verdict: string; edited: Item };
  expect(params.verdict).toBe("edited");
  expect(params.item).toBe("i6");
  // The edited prompt carries the learner's typed text composed with the original (the textarea
  // seeds the cursor at the start of the initial value).
  expect(params.edited.prompt).toContain("edited");
  expect(params.edited.prompt).toContain("Old prompt?");
  expect(params.edited.body.format).toBe("mcq");
});

test("hint: [h] asks nextHintLevel, then records hint_taken at the granted level", async () => {
  const client = new ScriptedClient([{ method: "nextHintLevel", reply: { ok: 1 } }]);
  const { mockInput, dispose } = await mountInteractive(quizPrefab, QUIZ_MCQ, client);
  mockInput.pressKey("h");
  await settle();
  dispose();

  expect(client.count("nextHintLevel")).toBe(1);
  const hintRecord = client.last("record");
  const signal = (hintRecord?.params as { signal: Record<string, unknown> }).signal;
  expect(signal).toEqual({ kind: "hint_taken", item: "i1", activity: "a1", level: 1 });
});

test("hint stack: the depth meter advances as rungs are taken (escalating stack)", async () => {
  // The Registrar grants level 1 then level 2; the header depth meter must climb 0/3 → 1/3 → 2/3
  // and each rung stack below it, visible at once (the v0.2 escalating-stack affordance).
  let granted = 0;
  const client = new ScriptedClient([{ method: "record", reply: { ok: null } }]);
  const realCall = client.call.bind(client);
  client.call = async (call) => {
    if (call.method === "nextHintLevel") {
      granted += 1;
      return {
        protocolVersion: 1,
        callId: `h${granted}`,
        elapsedMs: 0,
        result: { outcome: "ok" as const, value: granted },
      };
    }
    return realCall(call);
  };
  const { mockInput, captureCharFrame, renderOnce, dispose } = await mountInteractive(
    quizPrefab,
    QUIZ_MCQ,
    client,
  );
  mockInput.pressKey("h");
  await settle();
  mockInput.pressKey("h");
  await settle();
  await renderOnce();
  const frame = captureCharFrame();
  dispose();

  expect(frame).toContain("hints 2/3");
  expect(frame).toContain("just tell me");
  // Both rungs are stacked and visible at once (depth, not a single replaced line).
  expect(frame).toContain("▸ 1/3");
  expect(frame).toContain("▸ 2/3");
});

test("reveal before attempt: [r] surfaces the Registrar's Refusal, records nothing", async () => {
  const client = new ScriptedClient([
    { method: "mayReveal", reply: { refusal: revealRefusal("i1") } },
  ]);
  const { mockInput, captureCharFrame, renderOnce, dispose } = await mountInteractive(
    quizPrefab,
    QUIZ_MCQ,
    client,
  );
  mockInput.pressKey("r");
  await settle();
  await renderOnce();
  const frame = captureCharFrame();
  dispose();

  expect(client.count("mayReveal")).toBe(1);
  expect(client.count("record")).toBe(0); // a refused reveal records no Signal
  expect(frame).toContain("reveal requires a prior attempt");
});

test("reveal after attempt: [r] is permitted, records a revealed Signal and shows the answer", async () => {
  const client = new ScriptedClient([{ method: "mayReveal", reply: { ok: true } }]);
  const { mockInput, captureCharFrame, renderOnce, dispose } = await mountInteractive(
    quizPrefab,
    QUIZ_MCQ,
    client,
  );
  mockInput.pressEnter(); // attempt first
  await settle();
  mockInput.pressKey("r");
  await settle();
  await renderOnce();
  const frame = captureCharFrame();
  dispose();

  const reveal = client.calls.find(
    (c) =>
      c.method === "record" &&
      (c.params as { signal: { kind: string } }).signal.kind === "revealed",
  );
  expect(reveal).toBeDefined();
  expect(frame).toContain("moved"); // the answer is shown
});

test("exit ticket: [enter] reports exit_ticket_completed with all item ids", async () => {
  const client = new ScriptedClient();
  const { mockInput, dispose } = await mountInteractive(
    exitTicketPrefab,
    {
      session: "s1",
      items: [
        { item: "i1", prompt: "a" },
        { item: "i2", prompt: "b" },
      ],
    },
    client,
  );
  mockInput.pressEnter();
  await settle();
  dispose();

  const signal = (client.last("record")?.params as { signal: Record<string, unknown> }).signal;
  expect(signal).toEqual({ kind: "exit_ticket_completed", session: "s1", items: ["i1", "i2"] });
});

test("hint ladder exhausted: a refusal is rendered, no hint_taken recorded", async () => {
  const client = new ScriptedClient([
    { method: "nextHintLevel", reply: { refusal: hintExhaustedRefusal("i1") } },
  ]);
  const { mockInput, captureCharFrame, renderOnce, dispose } = await mountInteractive(
    quizPrefab,
    QUIZ_MCQ,
    client,
  );
  mockInput.pressKey("h");
  await settle();
  await renderOnce();
  const frame = captureCharFrame();
  dispose();

  expect(client.count("nextHintLevel")).toBe(1);
  expect(client.count("record")).toBe(0);
  expect(frame).toContain("already delivered");
});

import { expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import { LocalDispatchClient } from "../src/client";
import { quizPrefab } from "../src/prefabs/quiz";
import { mountInteractive, settle } from "./helpers";

// End-to-end through the real seam: a Prefab → LocalDispatchClient → the daemon's Dispatch →
// Registrar, over an in-memory DB with an injected clock. No socket, no tokens. This proves
// the renderer truly asks Dispatch (it grades nothing itself) and that a real Registrar
// Refusal — reveal-before-attempt — flows back as a structured value the UI renders, never
// an exception.

const HINTS = [
  { level: 1, text: "first" },
  { level: 2, text: "second" },
  { level: 3, text: "third" },
];

// Stand up a session with a proposed Item so reveal/attempt have something to bite on.
function seed(): { dispatch: Dispatch; clock: () => number } {
  const dispatch = new Dispatch(openDb(":memory:"));
  let now = 5_000_000;
  const clock = () => (now += 1000);
  const drive = (method: string, params: unknown) =>
    dispatch.handle({
      protocolVersion: 1,
      callId: `seed-${now}`,
      caller: "agent",
      method,
      params,
      context: { nowMs: clock(), session: "wire-sess" },
    });
  drive("openTrack", { id: "wire-trk", topic: "Rust", session: "wire-sess" });
  drive("openSession", { id: "wire-sess", track: "wire-trk" });
  drive("upsertConcept", {
    id: "wire-c1",
    label: "Move",
    track: "wire-trk",
    prereqs: [],
    session: "wire-sess",
  });
  drive("openActivity", { id: "wire-a1", session: "wire-sess", kind: "quiz" });
  drive("propose", {
    proposal: {
      id: "wire-i1",
      graderType: "deterministic",
      prompt: "Pass by value?",
      body: { format: "mcq", options: ["copied", "moved"], answerIndex: 1 },
      hints: HINTS,
      artifactRef: { artifact: "prefab", name: "quiz", props: {} },
      conceptLinks: ["wire-c1"],
      activityId: "wire-a1",
    },
    session: "wire-sess",
  });
  return { dispatch, clock };
}

const QUIZ = {
  item: "wire-i1",
  activity: "wire-a1",
  prompt: "Pass by value?",
  context: "lesson" as const,
  hints: HINTS,
  mode: { format: "mcq" as const, options: ["copied", "moved"], answerIndex: 1 },
};

test("reveal before any attempt is Refused by the real Registrar and rendered, not thrown", async () => {
  const { dispatch, clock } = seed();
  const client = new LocalDispatchClient(dispatch, "wire-sess", clock);
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    quizPrefab,
    QUIZ,
    client,
  );
  mockInput.pressKey("r"); // reveal with no prior attempt
  await settle();
  await renderOnce();
  const frame = captureCharFrame();
  dispose();
  expect(frame).toContain("reveal requires a prior attempt");
});

test("attempt then reveal is permitted by the real Registrar end to end", async () => {
  const { dispatch, clock } = seed();
  const client = new LocalDispatchClient(dispatch, "wire-sess", clock);
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    quizPrefab,
    QUIZ,
    client,
  );
  mockInput.pressArrow("down"); // pick "moved" (correct)
  mockInput.pressEnter(); // attempt — the Registrar now has an attempt on record
  await settle();
  mockInput.pressKey("r"); // reveal is now permitted
  await settle();
  await renderOnce();
  const frame = captureCharFrame();
  dispose();
  expect(frame).toContain("answer: moved");
});

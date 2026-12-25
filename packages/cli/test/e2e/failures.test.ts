import { afterEach, beforeEach, expect, test } from "bun:test";
import { choice, Learner, PLAN, type Reply, token, until } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const asks = (concept: string, text: string): Reply => ({
  turn: { question: choice(concept, text) },
});
const firstQuestion: Reply = {
  turn: { plan: PLAN, question: choice("shape", "Which key is at the root?") },
};

// What the tutor wrote to the model in its request number `n`.
function prompt(n: number): string {
  const request = learner.requests[n - 1];
  if (!request) throw new Error(`no model request number ${n}`);
  return JSON.stringify((request.body.input as object[]).at(-1));
}

// The tutor's turn as Anthropic's server sends it: the harness plays only the ChatGPT server.
function anthropicTurn(turn: object): Response {
  const usage = { input_tokens: 1000, output_tokens: 100 };
  const events = [
    { type: "message_start", message: { id: "m", role: "assistant", content: [], usage } },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "t", name: "tutor_turn", input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(turn) },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("a learner whose setup does not work reads what to do, does it, and the lesson starts", async () => {
  expect((await learner.output([])).text).toContain("Nothing yet");
  const lesson = learner.run(["learn", "Binary heaps"], { env: { ANTHROPIC_API_KEY: "late" } });
  await lesson.shows(
    "The tutor could not make its next question (no tutor provider configured",
    "if you set it after the daemon started, run `tuitor stop` first). Send any message",
  );
  const tutor = learner.processes("agent");
  expect(tutor).toHaveLength(1);

  learner.signIn("old");
  learner.replies.push({ status: 401, message: "Your token has expired." });
  lesson.say("go on");
  await lesson.shows(
    "The tutor could not make its next question (Your token has expired.). Run `tuitor login` to sign in again. Send any message to try again.",
  );
  expect(learner.requests.map((r) => r.authorization)).toEqual([`Bearer ${token("old")}`]);

  learner.signIn("new");
  learner.replies.push(firstQuestion);
  lesson.say("done");
  await lesson.shows("Queued for the tutor's next turn.", "Which key is at the root?");
  expect(learner.requests.slice(1).map((r) => r.authorization)).toEqual([`Bearer ${token("new")}`]);
  expect(learner.processes("agent")).toEqual(tutor);

  await lesson.quit();
  expect((await learner.output(["stop"])).code).toBe(0);
  const keys: (string | null)[] = [];
  const anthropic = Bun.serve({
    port: 0,
    fetch(request) {
      const key = request.headers.get("x-api-key");
      keys.push(key);
      if (key === "wrong") {
        const error = { type: "authentication_error", message: "invalid x-api-key" };
        return Response.json({ type: "error", error }, { status: 401 });
      }
      return anthropicTurn({ question: choice("insert", "Where does a new key go first?") });
    },
  });
  const env = {
    TUITOR_AGENT_PROVIDER: "anthropic",
    ANTHROPIC_API_KEY: "late",
    TUITOR_E2E_NETWORK: anthropic.url.origin,
  };
  const withKey = learner.run(["learn", "Binary heaps"], { env });
  await withKey.shows("Which key is at the root?");
  withKey.say("A");
  await withKey.shows("Where does a new key go first?");
  expect(keys).toEqual(["late"]);
  const doctor = await learner.output(["doctor"], { env: { ...env, ANTHROPIC_API_KEY: "wrong" } });
  expect(doctor.code).toBe(1);
  expect(doctor.text).toContain("Set ANTHROPIC_API_KEY to a key that works");
  expect(doctor.text).not.toContain("TUITOR_AGENT_MODEL");
  expect(keys.at(-1)).toBe("wrong");
  await anthropic.stop(true);
}, 60_000);

test("the tutor repairs a bad turn alone, and after two bad turns the learner goes on", async () => {
  learner.signIn();
  learner.replies.push(asks("shape", "A question with no plan"), firstQuestion);
  const lesson = learner.run(["learn", "Binary heaps"]);
  await lesson.shows("Which key is at the root?");
  expect(prompt(2)).toContain("the first turn must send the plan");

  const essay = choice("insert", "A question of no known kind", { kind: "essay" });
  learner.replies.push(
    { turn: { question: essay } },
    asks("insert", "Where does a new key go first?"),
  );
  lesson.say("A");
  await lesson.shows("Where does a new key go first?");
  expect(prompt(4)).toContain("malformed params: question.kind");

  learner.replies.push(
    { status: 500, message: "The server is busy." },
    asks("remove", "Which key moves to the root?"),
  );
  lesson.say("A");
  await lesson.shows("Which key moves to the root?");
  expect(prompt(6)).toContain("The server is busy.");

  const [tutor] = learner.processes("agent");
  learner.replies.push(new Promise(() => {}), asks("build", "How fast is the build?"));
  lesson.say("A");
  await until("the tutor thinks", () => learner.requests.length === 7);
  process.kill(tutor as number, "SIGKILL");
  await lesson.shows("How fast is the build?");

  const late = Promise.withResolvers<Reply>();
  learner.replies.push(late.promise, asks("shape", "What is above a leaf?"));
  lesson.say("A");
  await until("the tutor thinks", () => learner.requests.length === 9);
  const review = learner.run(["review"], { daysLater: 30 });
  await review.shows("card 1 of 4", "Which key is at the root?");
  review.say("A");
  await review.shows("✓ Right", "card 2 of 4");
  late.resolve(asks("shape", "A question for an old turn"));
  await lesson.shows("What is above a leaf?");
  expect(learner.requests).toHaveLength(10);
  expect(prompt(10)).toContain("(a stale or repeated turn)");
  expect(lesson.text()).not.toMatch(/could not|no plan|no known kind|old turn/);

  const code = {
    language: "js",
    starter: "function double(x) {}",
    tests: ["double(1) === 2", "double(2) === 4"],
  };
  const badCode = choice("insert", "Write double(x)", {
    kind: "code",
    options: undefined,
    answerIndex: undefined,
    code,
    modelAnswer: "function double(x) { return 2; }",
  });
  learner.replies.push({ text: "Let me think." }, { turn: { question: badCode } });
  // Turn 5 was the 5th teach check, so answering it fires an automatic re-test (zero model call).
  lesson.say("A");
  await lesson.shows("A question from earlier (re-test)");
  lesson.say("A");
  await lesson.shows(
    "The tutor could not make its next question",
    "double(2) === 4). Send any message to try again.",
  );
  expect(prompt(12)).toContain("expected one tutor_turn call, got none");
  learner.replies.push(asks("insert", "When does a new key stop?"));
  lesson.say("go on");
  await lesson.shows("When does a new key stop?");
  expect(learner.requests).toHaveLength(13);
}, 60_000);

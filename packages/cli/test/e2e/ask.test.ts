import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { choice, Learner, PLAN, until } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

type Item = { role: string; content?: string | { text: string }[] };

// All that the last request gave to the model. A tool would be one more item.
function lastRequest(): string[] {
  const items = learner.requests.at(-1)?.body.input as Item[];
  return items.map(
    ({ role, content }) =>
      `${role}: ${typeof content === "string" ? content : content?.map((c) => c.text).join("")}`,
  );
}
const instructions = expect.stringContaining("You answer questions inside a terminal app");

test("a learner asks quick questions beside an open lesson, and nothing is kept", async () => {
  learner.signIn();
  learner.replies.push({
    turn: { plan: PLAN, question: choice("shape", "Which key is at the root?") },
  });
  const lesson = learner.run(["learn", "Binary heaps"]);
  await lesson.shows("Which key is at the root?");
  const lessonTutor = learner.processes("agent");
  const askTutor = () => learner.processes("agent").find((pid) => !lessonTutor.includes(pid));

  learner.replies.push({ status: 401, message: "Your token has expired." });
  const ask = learner.run(["ask", "what", "is", "a", "monad"]);
  await ask.shows(
    "Quick question nothing is recorded",
    "❯ what is a monad",
    "The tutor could not answer (Your token has expired.). Run `tuitor login` in another terminal first. Send the question again.",
  );
  learner.replies.push({ text: "A monad chains steps." });
  ask.say("what is a monad");
  await ask.shows("A monad chains steps.");
  await ask.hides("The tutor is thinking");
  expect(lastRequest()).toEqual([instructions, "user: what is a monad"]);

  ask.type("\t");
  await ask.shows("q quit");
  ask.type("rp\t");
  await ask.shows("enter send");
  learner.replies.push({ text: "Yes, a list is one." });
  ask.say("like a list?");
  await ask.shows("❯ like a list?", "Yes, a list is one.");
  expect(ask.text()).not.toMatch(/not taken|just tell me|skill map/);
  expect(lastRequest()).toEqual([
    instructions,
    "user: what is a monad",
    "assistant: A monad chains steps.",
    "user: like a list?",
  ]);

  const first = askTutor();
  process.kill(first as number, "SIGKILL");
  await until("a new tutor for the ask", () => ![undefined, first].includes(askTutor()));
  learner.replies.push({ text: "A function can be one too." });
  ask.say("and a function?");
  await ask.shows("A function can be one too.");

  learner.replies.push({ turn: { question: choice("insert", "Where does a new key go?") } });
  lesson.say("A");
  await lesson.shows("✓ Right", "Where does a new key go?");

  expect(await ask.quit()).toBe(0);
  expect(ask.text().trim()).toBe(
    'quick answer — nothing saved. Teach it properly: tuitor learn "Monad"',
  );
  for (const file of ["tuitor.db", "tuitor.db-wal"]) {
    expect(readFileSync(join(learner.dir, file), "latin1")).not.toContain("monad");
  }
  const home = learner.run([]);
  expect(await home.shows("Your courses", "Binary heaps")).not.toContain("Monad");

  expect(learner.requests).toHaveLength(6);
  expect(learner.processes("agent")).toEqual(lessonTutor);
}, 60_000);

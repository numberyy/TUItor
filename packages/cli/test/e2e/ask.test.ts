import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { choice, Learner, PLAN, type Reply, until } from "./harness";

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
    "The tutor could not answer (Your token has expired.). Run `tuitor login` to sign in again. Send the question again.",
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
  const asked = learner.requests.length;
  learner.replies.push(new Promise<Reply>(() => {}), { text: "A function can be one too." });
  ask.say("and a function?");
  await until("the tutor asks the model", () => learner.requests.length === asked + 1);
  process.kill(first as number, "SIGKILL");
  await ask.shows("A function can be one too.");
  expect(askTutor()).not.toBe(first);
  expect(lastRequest()).toEqual([instructions, "user: and a function?"]);

  learner.replies.push({ turn: { question: choice("insert", "Where does a new key go?") } });
  lesson.say("A");
  await lesson.shows("✓ Right", "Where does a new key go?");

  await ask.quit();
  expect(ask.text().trim()).toBe(
    'quick answer — nothing saved. Teach it properly: tuitor learn "Monad"',
  );
  await forgotten("monad");
  learner.replies.push({ text: "A tree kept in an array." });
  const onTopic = learner.run(["ask", "binary", "heaps"]);
  const answered = await onTopic.shows("Quick question", "A tree kept in an array.");
  expect(answered).not.toContain("Where does a new key go?");
  await onTopic.quit();
  const home = learner.run([]);
  expect(await home.shows("Your courses", "Binary heaps")).not.toContain("Monad");

  expect(learner.requests).toHaveLength(8);
  expect(learner.processes("agent")).toEqual(lessonTutor);

  learner.replies.push({ text: "A horse with stripes." });
  const killed = learner.run(["ask", "what", "is", "a", "zebra"]);
  await killed.shows("A horse with stripes.");
  await killed.kill();
  await forgotten("zebra");

  learner.replies.push({ text: "Black on white." });
  const crashed = learner.run(["ask", "zebra", "stripes"]);
  await crashed.shows("Black on white.");
  process.kill(learner.processes("daemon")[0] as number, "SIGKILL");
  await crashed.ended(1);
  await lesson.ended(1);
  expect((await learner.output(["ping"])).code).toBe(0);
  await forgotten("zebra");

  learner.replies.push({ text: "A forest giraffe." });
  const open = learner.run(["ask", "what", "is", "an", "okapi"]);
  await open.shows("A forest giraffe.");
  const notCourse = await learner.output(["forget", "okapi"]);
  expect(notCourse.code).toBe(1);
  expect(notCourse.text).toContain('"okapi" is not the name of one course');
  expect(notCourse.text).not.toMatch(/okapi\s+\(|ask:/i);
  expect((await learner.output(["stop"])).code).toBe(0);
  await open.ended(1);
  await forgotten("okapi");
  expect(readFileSync(join(learner.dir, "run", "tuitord.log"), "utf8")).not.toMatch(/error/i);
}, 60_000);

test("tuitor ask preserves unquoted flag-like words such as --force in the question", async () => {
  learner.signIn();
  learner.replies.push({ text: "It overwrites remote history." });
  const ask = learner.run(["ask", "what", "does", "git", "push", "--force", "do?"]);
  await ask.shows("❯ what does git push --force do?", "It overwrites remote history.");
  expect(lastRequest()).toEqual([instructions, "user: what does git push --force do?"]);
  await ask.quit();
}, 60_000);

// Nothing of a quick question stays in the database file or its WAL. The daemon forgets it when its
// screen leaves, so the test waits for that.
async function forgotten(word: string): Promise<void> {
  const kept = (file: string) => {
    const path = join(learner.dir, file);
    return existsSync(path) && readFileSync(path, "latin1").toLowerCase().includes(word);
  };
  await until(`no "${word}" in the database`, () => !kept("tuitor.db") && !kept("tuitor.db-wal"));
}

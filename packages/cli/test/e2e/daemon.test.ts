import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { choice, Learner, PLAN, type Reply, token, until } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const STOPPED =
  "tuitor: the daemon stopped. Run the same command again: the recorded answers are safe";

const asks = (concept: string, text: string): Reply => ({
  turn: { question: choice(concept, text) },
});
const times = (text: string, part: string): number => text.split(part).length - 1;
const runFiles = (): string[] => readdirSync(join(learner.dir, "run"));
const daemonLog = (): string => readFileSync(join(learner.dir, "run", "tuitord.log"), "utf8");
const tutorEnds = () =>
  until("the tutor process ends", () => learner.processes("agent").length === 0);

// The daemon dies with no time to clean up, as after a crash.
function killDaemon(): void {
  const [pid] = learner.processes("daemon");
  process.kill(pid as number, "SIGKILL");
}

test("a learner loses no answer when the daemon is killed or stopped during a lesson", async () => {
  learner.signIn();
  const late = Promise.withResolvers<Reply>();
  learner.replies.push(
    { turn: { plan: PLAN, question: choice("shape", "Which key is at the root?") } },
    late.promise,
  );
  const first = learner.run(["learn", "Binary heaps"]);
  await first.shows("Which key is at the root?");
  first.say("A");
  await until("the tutor asks the model", () => learner.requests.length === 2);
  killDaemon();
  expect(await first.ended()).toBe(1);
  expect(first.text().trim()).toBe(STOPPED);
  late.resolve(asks("insert", "Is this too late?"));
  await tutorEnds();

  learner.replies.push(asks("insert", "Where does a new key go?"), new Promise(() => {}));
  const second = learner.run(["resume"]);
  await second.shows("Which key is at the root?", "✓ Right", "Where does a new key go?");
  second.say("A");
  await until("the tutor asks the model", () => learner.requests.length === 4);
  const [daemon] = learner.processes("daemon");
  expect(await learner.output(["stop"])).toEqual({
    code: 0,
    text: `Stopped tuitord (pid ${daemon}) for ${learner.dir}.`,
  });
  expect(await second.ended()).toBe(1);
  expect(second.text().trim()).toBe(STOPPED);
  expect([...learner.processes("daemon"), ...learner.processes("agent")]).toEqual([]);
  expect(runFiles()).toEqual(["tuitord.log"]);
  expect(daemonLog()).toBe("");

  const code = { language: "js", starter: "// your code", tests: ["up(1) === 0", "up(2) === 0"] };
  const write = {
    concept: "remove",
    targetLevel: 3,
    form: "apply",
    kind: "code",
    text: "Write up(i): the parent of key i.",
    code,
    modelAnswer: "const up = (i) => (i - 1) >> 1;",
  };
  learner.replies.push({ turn: { question: write }, cached: 800 });
  const third = learner.run(["resume"], { rows: 50 });
  const history = await third.shows("Where does a new key go?", "Write up(i)", "// your code");
  expect(times(history, "✓ Right")).toBe(2);
  third.type("let parent;");
  await third.shows("let parent;");
  killDaemon();
  expect(await third.ended()).toBe(1);
  expect(third.text().trim()).toBe(
    `tuitor: your code was not kept: the daemon stopped\n${STOPPED}`,
  );
  await tutorEnds();
  expect(daemonLog()).toBe("");
  expect(await learner.output(["stop"])).toEqual({
    code: 0,
    text: `Cleared a stale pid file for ${learner.dir} (no daemon was running).`,
  });
  expect(runFiles()).toEqual(["tuitord.log"]);

  const recordings = readdirSync(join(learner.dir, "recordings"));
  expect(recordings).toHaveLength(3);
  for (const file of recordings) {
    const events = readFileSync(join(learner.dir, "recordings", file), "utf8").trimEnd();
    expect(events.split("\n").map((event) => JSON.parse(event)).length).toBeGreaterThan(1);
  }

  learner.replies.push({ text: "OK" });
  const doctor = await learner.output(["doctor"], { env: { COLORTERM: "truecolor" } });
  expect(doctor.code).toBe(0);
  for (const line of [
    "truecolor: yes",
    "provider: openai-codex (resolves)",
    "Codex credential: present (account acct_test)",
    "credential check: OK — OAuth token valid",
    "model check: OK — answered in",
    "80% of input tokens read from cache (800 read / 0 written / 200 uncached)",
    "You are good to go — the tutor will run on openai-codex with gpt-6.2-sol.",
  ]) {
    expect(doctor.text).toContain(line);
  }
  expect(doctor.text).not.toContain(token("learner").slice(0, 20));
  expect(learner.requests).toHaveLength(6);
}, 60_000);

test("a learner reads why a command cannot start, and no old lesson is overwritten", async () => {
  mkdirSync(join(learner.dir, "run"));
  const refusal = { refused: "protocol version", reason: "daemon speaks v1", permitted: [] };
  const refuse = JSON.stringify({ kind: "handshake_refusal", protocolVersion: 1, refusal });
  for (const [answer, reason] of [
    [
      `${refuse}\n`,
      "handshake refused: daemon speaks v1. Run `tuitor stop`, then run this command again",
    ],
    ["", "the daemon stopped"],
  ] as const) {
    const otherDaemon = Bun.listen({
      unix: join(learner.dir, "run", "tuitord.sock"),
      socket: { data: (socket) => void socket.end(answer) },
    });
    expect(await learner.output(["ping"])).toEqual({ code: 1, text: `tuitor: ${reason}` });
    otherDaemon.stop(true);
  }

  const data = join(learner.dir, "tuitor.db");
  const archive = join(learner.dir, "tuitor-2026-07.db");
  const aside = join(learner.dir, "aside.db");
  const old = new Database(data);
  old.exec("CREATE TABLE items (id TEXT); INSERT INTO items VALUES ('an old lesson')");
  old.close();
  writeFileSync(archive, "an older lesson");
  const refused = await learner.output(["ping"]);
  expect(refused.code).toBe(1);
  expect(refused.text.replaceAll("\n", "")).toBe(
    `tuitor: tuitord did not start: ${data} is a database from before the Socratic loop, and ${archive} already exists: move one of them away, then start tuitord again`,
  );
  expect(readFileSync(archive, "utf8")).toBe("an older lesson");

  renameSync(data, aside);
  mkdirSync(data);
  const start = performance.now();
  expect(await learner.output(["ping"])).toEqual({
    code: 1,
    text: "tuitor: tuitord did not start: unable to open database file",
  });
  // The command waits 5 s for a daemon that is slow to start, not for one that ended.
  expect(performance.now() - start).toBeLessThan(5_000);

  rmdirSync(data);
  renameSync(aside, data);
  renameSync(archive, aside);
  expect((await learner.output(["ping"])).text).toMatch(/^tuitord ok \(v\d+\)$/);
  expect(readFileSync(archive, "latin1")).toContain("an old lesson");

  writeFileSync(join(learner.dir, "recordings"), "");
  const learn = await learner.output(["learn", "Binary heaps"], {
    env: { ANTHROPIC_API_KEY: "k" },
  });
  expect(learn.code).toBe(1);
  expect(learn.text).toContain("tuitor: EEXIST: file already exists");
  await tutorEnds();
  const resume = await learner.output(["resume"]);
  expect(resume.code).toBe(1);
  expect(resume.text).toStartWith("no tutor provider configured — run `tuitor login`");
  expect(learner.requests).toEqual([]);
}, 60_000);

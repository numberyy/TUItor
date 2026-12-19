import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { runReview } from "../src/index";
import { startReviewSession } from "../src/review";

// `tuitor review` end-to-end over the REAL socket with NO agent and NO model (spec 12 §6.5): a real
// tuitord, two cards made in a lesson (a multiple-choice answer and a graded free answer), and the review
// screen running in THIS process on a createTestRenderer-backed Shell. The daemon grades the
// multiple-choice card; the learner grades the free card after its model answer shows. Zero tokens.

const TRACK = "track:review-it";
const DAY = 86_400_000;

let daemon: DaemonRunHandle;
let dir: string;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-cli-review-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});

afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
}, 15_000);

// A lesson's first turns through Dispatch, with the agent's moves written out: a right multiple-choice
// answer and a free answer the tutor grades right. Both are unprompted Checks, so both become cards,
// due days after `atMs`.
async function seed(conn: Conn, atMs: number): Promise<void> {
  const S = "review-seed-sess";
  let n = 0;
  const send = async (
    caller: "agent" | "renderer",
    method: string,
    params: Record<string, unknown>,
  ) => {
    const r = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `seed-${n++}`,
      caller,
      method,
      params,
      context: { nowMs: atMs + n, session: S },
    });
    if (r.result.outcome !== "ok") throw new Error(`${method}: ${JSON.stringify(r.result)}`);
    return r;
  };
  await send("renderer", "learnTrack", {
    track: TRACK,
    topic: "Review",
    session: S,
    posture: "teach",
  });
  const q = (concept: string, extra: Record<string, unknown>) => ({
    concept,
    targetLevel: 1,
    form: "recall",
    kind: "free",
    modelAnswer: "the target stays inside lo..hi",
    ...extra,
  });
  await send("agent", "tutorTurn", {
    turn: 1,
    plan: [
      { id: "halving", label: "rule out half" },
      { id: "invariant", label: "target stays in range" },
      { id: "bounds", label: "lo and hi updates" },
      { id: "complexity", label: "why log n" },
    ],
    question: q("halving", {
      kind: "mcq",
      text: "Q1: what does one comparison rule out?",
      options: ["half the range", "one item", "nothing"],
      answerIndex: 0,
    }),
  });
  await send("renderer", "answer", { kind: "text", text: "A" });
  await send("agent", "tutorTurn", {
    turn: 2,
    question: q("invariant", { text: "Q2: what stays true?" }),
  });
  await send("renderer", "answer", { kind: "text", text: "the target is in lo..hi" });
  await send("agent", "tutorTurn", {
    turn: 3,
    grade: { verdict: "correct" },
    question: q("bounds", { text: "Q3: how does lo move?" }),
  });
}

async function waitForFrame(
  setup: { renderOnce: () => Promise<void>; captureCharFrame: () => string },
  needle: string,
  tries = 400,
): Promise<string> {
  for (let i = 0; i < tries; i++) {
    await setup.renderOnce();
    const f = setup.captureCharFrame();
    if (f.includes(needle)) return f;
    await Bun.sleep(25);
  }
  throw new Error(`frame never showed "${needle}"`);
}

test("tuitor review runs the due cards: the app grades a multiple-choice card, the learner a free one", async () => {
  const conn = await connectOrSpawn(env);
  const atMs = 1_000_000;
  await seed(conn, atMs);
  let t = atMs + 30 * DAY;
  const clock = () => (t += 1000);
  const setup = await createTestRenderer({ width: 70, height: 22 });
  const review = await startReviewSession(conn, TRACK, {
    clock,
    sessionId: () => "review:it",
    makeRenderer: async () => setup.renderer,
    mode: "alternate-screen",
    record: false,
  });
  try {
    expect(review.queued).toBe(2);
    const f1 = await waitForFrame(setup, "Q1: what does one comparison rule out?");
    expect(f1).toContain("A  half the range");
    expect(f1).toContain("Review  card 1 of 2");
    expect(f1).toContain("Review · rule out half");
    expect(f1).toContain("2 due");
    // Typed in the composer, like the learner: the answer goes through the screen's own submit.
    setup.mockInput.typeText("A");
    setup.mockInput.pressEnter();
    const f2 = await waitForFrame(setup, "Q2: what stays true?");
    expect(f2).toContain("1 due");
    await review.review.submit("lo and hi keep it between them");
    const shown = await waitForFrame(setup, "Were you right?");
    expect(shown).toContain("the target stays inside lo..hi");
    await review.review.submit("maybe");
    await waitForFrame(setup, "Type y (right)");
    await review.review.submit("y");
    // The screen stays after the last card, with its result, until the learner quits.
    const end = await waitForFrame(setup, "Review done: 2 of 2 right.");
    expect(end).toContain("Review done. Press tab, then q to quit");
    setup.mockInput.pressTab();
    setup.mockInput.pressKey("q");
    expect(await review.done).toEqual({ reviewed: 2, right: 2 });
    // Both cards were rescheduled: nothing is due at the same time any more.
    const again = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "after",
      caller: "renderer",
      method: "dueCards",
      params: {},
      context: { nowMs: t },
    });
    expect(again.result).toMatchObject({ outcome: "ok", value: [] });
  } finally {
    review.stop();
    disconnect(conn);
  }
}, 30_000);

// The empty-queue pre-flight (live dogfood): `tuitor review` with nothing due used to boot the FULL
// alternate-screen renderer, tear it down, and only then print "…your review queue is empty (empty)."
// — a jarring flash plus a doubled "(empty)" (the ticket's source printed verbatim). Now runReview
// pre-flights dueCards over the socket BEFORE any renderer exists: the injected makeRenderer here is
// POISONED, so this test proves the empty path never touches the terminal, and the printed line is the
// single clean sentence.
test("tuitor review with an empty queue prints one clean line and never boots the renderer", async () => {
  const conn = await connectOrSpawn(env);
  // A learner with a Track but NOTHING scheduled — the exact live state. The Track must exist so the
  // most-recent-track resolution passes and the pre-flight (not the nothing-learned line) is what fires.
  await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "seed-empty-track",
    caller: "renderer",
    method: "learnTrack",
    params: { track: TRACK, topic: "Review", session: "empty-sess" },
    context: { nowMs: 1000, session: "empty-sess" },
  });
  disconnect(conn);

  const printed: string[] = [];
  const errs: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stdout.write as unknown) = (s: string | Uint8Array) => {
    printed.push(String(s));
    return true;
  };
  (process.stderr.write as unknown) = (s: string | Uint8Array) => {
    errs.push(String(s));
    return true;
  };
  try {
    await runReview(env, {
      // If the empty-queue path ever reaches the renderer again, this throws and runReview surfaces it
      // on stderr — asserted empty below (never a silent pass).
      makeRenderer: async () => {
        throw new Error("empty queue must not boot the alternate-screen renderer");
      },
      record: false,
    });
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  const out = printed.join("");
  expect(out).toContain("Nothing due right now — your review queue is empty.");
  // The doubled-source wart: the old message rendered the ticket's "empty" source as "(empty)".
  expect(out).not.toContain("(empty)");
  expect(errs.join("")).toBe("");
}, 15_000);

// A lesson whose first question is a code question, answered with code that passes its tests: an
// unprompted Check, so it becomes a code card.
const RIGHT = "function sum(xs) { return xs.reduce((a, b) => a + b, 0); }";
async function seedCode(conn: Conn, atMs: number): Promise<void> {
  const S = "review-code-seed";
  let n = 0;
  const send = async (
    caller: "agent" | "renderer",
    method: string,
    params: Record<string, unknown>,
  ) => {
    const r = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `code-seed-${n++}`,
      caller,
      method,
      params,
      context: { nowMs: atMs + n, session: S },
    });
    if (r.result.outcome !== "ok") throw new Error(`${method}: ${JSON.stringify(r.result)}`);
  };
  await send("renderer", "learnTrack", {
    track: TRACK,
    topic: "Review",
    session: S,
    posture: "teach",
  });
  await send("agent", "tutorTurn", {
    turn: 1,
    plan: [
      { id: "sum", label: "summing a list" },
      { id: "map", label: "map" },
      { id: "filter", label: "filter" },
      { id: "reduce", label: "reduce" },
    ],
    question: {
      concept: "sum",
      targetLevel: 2,
      form: "apply",
      kind: "code",
      text: "Write sum(xs): the sum of the numbers in xs.",
      code: {
        language: "js",
        starter: "function sum(xs) {\n  // your code\n}",
        tests: ["sum([1, 2, 3]) === 6", "sum([]) === 0"],
      },
      modelAnswer: RIGHT,
    },
  });
  await send("renderer", "answer", { kind: "code", code: RIGHT });
}

test("a code card opens its editor: q typed there is code, Tab cycles, ctrl-s runs the tests", async () => {
  const conn = await connectOrSpawn(env);
  const atMs = 1_000_000;
  await seedCode(conn, atMs);
  let t = atMs + 30 * DAY;
  const clock = () => (t += 1000);
  const setup = await createTestRenderer({ width: 80, height: 30 });
  const review = await startReviewSession(conn, TRACK, {
    clock,
    sessionId: () => "review:code",
    makeRenderer: async () => setup.renderer,
    mode: "alternate-screen",
    record: false,
  });
  try {
    expect(review.queued).toBe(1);
    const f = await waitForFrame(setup, "Write sum(xs)");
    expect(f).toContain("The app runs these tests on your code:");
    expect(f).toContain("sum([]) === 0");
    expect(f).toContain("ctrl-s submit");
    expect(f).toContain("function sum(xs) {");
    const editor = review.review.codeEditor;
    expect(editor?.focused).toBe(true);
    // A letter typed in the editor is code: the session does not quit.
    setup.mockInput.pressKey("q");
    await setup.renderOnce();
    expect(editor?.plainText.startsWith("q")).toBe(true);
    // Tab: editor → off both → composer → editor.
    setup.mockInput.pressTab();
    expect(editor?.focused).toBe(false);
    expect(review.shell.input?.focused).toBe(false);
    setup.mockInput.pressTab();
    expect(review.shell.input?.focused).toBe(true);
    setup.mockInput.pressTab();
    expect(editor?.focused).toBe(true);
    editor?.setText(RIGHT);
    setup.mockInput.pressKey("s", { ctrl: true });
    // The only card is graded right: its test result stays on the screen until the learner quits.
    const end = await waitForFrame(setup, "Review done: 1 of 1 right.");
    expect(end).toContain("2 of 2 tests pass");
    expect(end).toContain("0 due");
    // The code card's editor is gone, so focus is back on the composer: Tab, then q quits.
    expect(review.shell.input?.focused).toBe(true);
    setup.mockInput.pressTab();
    setup.mockInput.pressKey("q");
    expect(await review.done).toEqual({ reviewed: 1, right: 1 });
  } finally {
    review.stop();
    disconnect(conn);
  }
}, 30_000);

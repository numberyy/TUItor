import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { runReview } from "../src/index";
import { reviewActivity, startReviewSession } from "../src/review";

// `tuitor review` end-to-end over the REAL socket with NO agent and NO model (P1-2; doc 6 §8). This is
// the audit's load-bearing proof that "review runs offline with zero tokens" is no longer false: a real
// tuitord, two FSRS-due scheduled Items, and the offline-review driver running the live renderer in THIS
// process over a createTestRenderer-backed Shell — zero tokens, no terminal, no API. The driver sequences
// the Conductor's four routes (startReview → reviewNext/reviewSubmit → reviewFinish): the first due quiz
// renders (asserted), the learner attempts it (the attempt routes through reviewSubmit, the Registrar
// records it), the queue advances to the second quiz (asserted), and reviewFinish composes the exit
// ticket (asserted) — a full due-queue session end-to-end.

const TRACK = "track:review-it";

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

const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];

// Seed two due, scheduled MCQ Items on distinct Concepts entirely through Dispatch — the same shape the
// daemon's conductor-dispatch test uses, but for the CLI driver. Scheduled at `atMs`, so they are FSRS-due
// at any clock >= atMs (newCardState makes a fresh card due immediately).
async function seed(conn: Conn, atMs: number): Promise<void> {
  const S = "review-seed-sess";
  let n = 0;
  const send = (method: string, params: Record<string, unknown>) =>
    call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `seed-${n++}`,
      caller: "renderer",
      method,
      params,
      context: { nowMs: atMs, session: S },
    });
  await send("openTrack", { id: TRACK, topic: "Review", session: S });
  await send("openSession", { id: S, track: TRACK });
  await send("openActivity", { id: "a1", session: S, kind: "quiz" });
  for (const [item, concept, prompt] of [
    ["i1", "c1", "Q1: does it move?"],
    ["i2", "c2", "Q2: does it copy?"],
  ]) {
    await send("upsertConcept", {
      id: concept,
      label: concept,
      track: TRACK,
      prereqs: [],
      session: S,
    });
    await send("propose", {
      proposal: {
        id: item,
        graderType: "deterministic",
        prompt,
        body: { format: "mcq", options: ["no", "yes"], answerIndex: 1 },
        hints: HINTS,
        artifactRef: { artifact: "prefab", name: "quiz", props: {} },
        conceptLinks: [concept],
        activityId: "a1",
      },
      session: S,
    });
    await send("ratify", { item, verdict: "kept" });
    await send("schedule", { item });
  }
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

// Find the live quiz renderable for an item id on the Shell's transcript and drive its key handler
// directly (the offline-review driver mounts it through the same registry/Shell path the lesson loop uses).
function quizFor(renderer: { root: { getChildren(): unknown[] } }, item: string) {
  const root = renderer.root as {
    getChildren(): {
      id: string;
      getChildren(): { id: string; getChildren(): { id: string }[] }[];
    }[];
  };
  const widget = root
    .getChildren()[0]
    ?.getChildren()
    .find((c) => c.id === "transcript")
    ?.getChildren()
    .find((c) => c.id === `quiz-${item}`) as
    | { focus: () => void; onKeyDown?: (k: unknown) => void }
    | undefined;
  return widget;
}

test("tuitor review drives a due-queue end-to-end: two due quizzes render, both grade through reviewSubmit, the exit ticket composes", async () => {
  const conn = await connectOrSpawn(env);
  const atMs = 1_000_000;
  await seed(conn, atMs);

  // A monotonic injected clock that starts AFTER the seed so both scheduled Items are due.
  let t = atMs + 1000;
  const clock = () => (t += 1000);

  const setup = await createTestRenderer({ width: 70, height: 22 });
  const review = await startReviewSession(conn, TRACK, {
    clock,
    sessionId: () => "review:it",
    makeRenderer: async () => setup.renderer,
    mode: "alternate-screen",
    // No real terminal in a test → no recording (the recorder/tee is exercised by recording.test.ts and
    // live-recording.test.ts; here we isolate the review loop).
    record: false,
  });

  try {
    expect(review.queued).toBe(2);

    // The Conductor armed the interleaved queue; the driver mounted the first due quiz. Either Q1 or Q2
    // may lead (interleaving orders by Concept), so resolve which item is showing from the frame.
    const f1 = await waitForFrame(setup, "Q");
    const firstItem = f1.includes("Q1") ? "i1" : "i2";
    expect(f1).toContain(f1.includes("Q1") ? "Q1: does it move?" : "Q2: does it copy?");

    // Attempt the first quiz: arrow-down to the correct "yes" (index 1), Enter submits. The submit routes
    // through the review client → reviewSubmit (the Conductor grades it and advances the queue).
    const q1 = quizFor(setup.renderer, firstItem);
    if (!q1) throw new Error("first quiz renderable not found");
    q1.focus();
    q1.onKeyDown?.({ name: "down", ctrl: false, meta: false });
    q1.onKeyDown?.({ name: "return", ctrl: false, meta: false });

    // The queue advances to the SECOND quiz (a fresh frame for the other item) — proof the attempt graded
    // through reviewSubmit and the driver re-polled reviewNext.
    const secondItem = firstItem === "i1" ? "i2" : "i1";
    const secondPrompt = secondItem === "i1" ? "Q1: does it move?" : "Q2: does it copy?";
    const f2 = await waitForFrame(setup, secondPrompt);
    expect(f2).toContain(secondPrompt);

    const q2 = quizFor(setup.renderer, secondItem);
    if (!q2) throw new Error("second quiz renderable not found");
    q2.focus();
    q2.onKeyDown?.({ name: "down", ctrl: false, meta: false });
    q2.onKeyDown?.({ name: "return", ctrl: false, meta: false });

    // The queue drains → reviewFinish composes the exit ticket. Both Items were answered correctly, so
    // the ticket is the reviewed-well bookend over both.
    const ticket = await review.done;
    expect(ticket.source).toBe("reviewed_well");
    expect(ticket.items.sort()).toEqual(["i1", "i2"]);
  } finally {
    review.stop();
    disconnect(conn);
  }
}, 30_000);

test("reviewActivity names a stable session-scoped activity", () => {
  expect(reviewActivity("review:1")).toBe("review:1:review");
});

// The empty-queue pre-flight (live dogfood): `tuitor review` with nothing due used to boot the FULL
// alternate-screen renderer, tear it down, and only then print "…your review queue is empty (empty)."
// — a jarring flash plus a doubled "(empty)" (the ticket's source printed verbatim). Now runReview
// pre-flights dueReviews over the socket BEFORE any renderer exists: the injected makeRenderer here is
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
    method: "openTrack",
    params: { id: TRACK, topic: "Review", session: "empty-sess" },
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

import { createCliRenderer } from "@opentui/core";
import {
  CardReview,
  KEEP_RECORDINGS,
  type RecorderClock,
  type ReviewTally,
  recordingsDir,
  SessionRecorder,
  Shell,
  type ShellMode,
  statusBarPrefab,
  teeStream,
} from "@tuitor/renderer";
import { type DispatchResponse, DueCard, PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call } from "./client";
import { SocketDispatchClient } from "./live";

// `tuitor review`: the due cards, offline (spec 12 §6.5). No agent and no model run: zero tokens. A
// card is a question from a lesson; the daemon grades a multiple-choice answer, the learner grades a
// free one after seeing its model answer (renderer CardReview). Each answer is a review row of the
// card's Track: a miss lowers that Concept's level (a right answer never raises one), and the card
// is rescheduled.

// The deterministic seams a review session needs. The clock rides the Dispatch context (ADR-0010);
// makeRenderer/mode/recording mirror live.ts so the integration test stands a test renderer in for the
// real terminal (no real terminal, no API).
export type ReviewDeps = {
  clock?: () => number;
  sessionId?: () => string;
  makeRenderer?: typeof createCliRenderer;
  mode?: ShellMode;
  // The asciinema recording seam, same shape as live.ts: the cast is teed off the renderer's stdout.
  record?: boolean;
  out?: NodeJS.WriteStream;
  recordingClock?: RecorderClock;
  recordingsRoot?: string;
};

export type ReviewSession = {
  // The Shell the cards print on — exposed so the integration test asserts frames and answers.
  shell: Shell;
  review: CardReview;
  // How many cards this sitting reviews (at most 20).
  queued: number;
  // Resolves once every card is answered or the learner quit, after the renderer is gone.
  done: Promise<ReviewTally>;
  // End the review: close the session and destroy the renderer. Idempotent.
  stop(): void;
};

function okValue(res: DispatchResponse, what: string): unknown {
  if (res.result.outcome === "refusal") {
    throw new Error(`review ${what} refused: ${res.result.refusal.reason}`);
  }
  if (res.result.outcome === "error") {
    throw new Error(`review ${what} failed: ${res.result.error.message}`);
  }
  return res.result.value;
}

const KEYS = "tab → q quit";

// Open a review session (bound to `track`: a sessions row needs one, the cards come from every Track),
// read the due cards, and run them on a live renderer.
export async function startReviewSession(
  conn: Conn,
  track: string,
  deps: ReviewDeps = {},
): Promise<ReviewSession> {
  const clock = deps.clock ?? Date.now;
  const session = (deps.sessionId ?? (() => `review:${clock()}`))();
  const client = new SocketDispatchClient(conn, session, clock);
  okValue(
    await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `${session}-open`,
      caller: "renderer",
      method: "openSession",
      params: { id: session, track },
      context: { nowMs: clock(), session },
    }),
    "openSession",
  );
  const cards = DueCard.array().parse(
    okValue(await client.call({ method: "dueCards", params: {} }), "dueCards"),
  );

  const out = deps.out ?? process.stdout;
  const recorder =
    deps.record === false
      ? undefined
      : new SessionRecorder(
          deps.recordingsRoot ?? recordingsDir(conn.paths.dataDir),
          session,
          out.columns ?? 80,
          out.rows ?? 24,
          deps.recordingClock ?? Date.now,
          KEEP_RECORDINGS,
        );
  const stdout = recorder ? teeStream(out, recorder) : out;
  const renderer = await (deps.makeRenderer ?? createCliRenderer)({ exitOnCtrlC: false, stdout });
  // The status bar's "due" counts down as cards are answered.
  const showDue = (tally: ReviewTally): void => {
    const due = cards.length - tally.reviewed;
    shell.mount(statusBarPrefab, { mastery: [], reviewDebt: due, keys: KEYS }, "pinned");
  };
  const submit = (text: string): void => {
    review.submit(text).catch((e) => shell.showNotice(`Not taken: ${String(e)}`, "error"));
  };
  const shell = new Shell(renderer, client, { input: { submit }, clock, mode: deps.mode });
  const review = new CardReview(shell, client, cards, showDue);
  showDue(review.tally);

  let stopped = false;
  let quit: (tally: ReviewTally) => void = () => {};
  const quitted = new Promise<ReviewTally>((resolve) => {
    quit = resolve;
  });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    quit(review.tally);
    shell.destroy();
    renderer.destroy();
    recorder?.close();
  };
  // Ctrl-C quits. `q` quits only when neither the composer nor a code card's editor has focus (a
  // letter typed there is an answer). Tab moves focus from the composer to the open code editor if
  // there is one, from there off both, and from there back to the composer.
  renderer.keyInput.on("keypress", (key: { name: string; ctrl: boolean }) => {
    const editor = review.codeEditor;
    if (key.ctrl && key.name === "c") stop();
    else if (key.name === "tab") {
      if (shell.input?.focused === true) {
        if (editor) editor.focus();
        else shell.input.blur();
      } else if (editor?.focused === true) editor.blur();
      else shell.focusInput();
    } else if (
      key.name === "q" &&
      !key.ctrl &&
      shell.input?.focused !== true &&
      editor?.focused !== true
    )
      stop();
  });

  const closeSession = () =>
    call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `${session}-close`,
      caller: "renderer",
      method: "closeSession",
      params: { session },
      context: { nowMs: clock(), session },
    });
  const done = Promise.race([review.done, quitted]).then(async (tally) => {
    await closeSession();
    stop();
    return tally;
  });
  review.start();
  return { shell, review, queued: cards.length, done, stop };
}

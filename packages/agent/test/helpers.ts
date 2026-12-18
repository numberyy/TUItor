import type { Dispatch } from "@tuitor/daemon";
import {
  type ArtifactRef,
  type Digest,
  type DispatchRequest,
  type ItemBody,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import type { AgentMove, Script } from "../src/index";
import { ScriptedAgent } from "../src/index";

// Shared, readable, deterministic fixtures and the in-process recorder for the scripted-agent
// integration suite. The recorder drives one Dispatch directly — the renderer side and the
// scripted agent side both as plain calls over the same Dispatch, in a fixed order under an
// injected clock — so the resulting Journal is byte-stable and checked in (gen-scripted-fixture
// regenerates it; CI diffs it). The separate integration.test.ts exercises the SAME arc over
// real OS processes; this recorder is the determinism source the fixture and verification mode
// depend on (cross-process interleaving is not byte-stable, single-process is).

export const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];
export const MCQ: ItemBody = { format: "mcq", options: ["a", "b"], answerIndex: 0 };
export const REF: ArtifactRef = { artifact: "prefab", name: "quiz", props: {} };

export const SESSION = "scr-sess";
export const TRACK = "scr-trk";
export const CONCEPT = "scr-c1";
export const ACTIVITY = "scr-a1";
export const ITEM = "scr-i1";

// The scripted teaching arc, as fixture data. The agent is woken three times and answers each
// wake with tutoring moves: (1) on the learner's message it opens an Activity, proposes an
// Item, and mounts its quiz; (2) on the learner's "just tell me" it requests a reveal — which is
// Refused because no attempt has landed yet — and takes the permitted hint instead; (3) on the
// mechanical burst after the learner answers, it ratifies and schedules the Item and submits a
// judged GradeReport. Every documented flow the step names is here: propose, open/close
// Activity, reveal-Refusal-then-hint, judged GradeReport.
export const SCRIPT: Script = [
  {
    match: { reason: "learner_message", summaryIncludes: ["borrow"] },
    moves: [
      dispatch("openActivity", { id: ACTIVITY, session: SESSION, kind: "quiz" }),
      dispatch("propose", {
        proposal: {
          id: ITEM,
          graderType: "judged",
          prompt: "Explain borrowing",
          body: { format: "explain_back", rubric: "mentions aliasing xor mutation" },
          hints: HINTS,
          artifactRef: REF,
          conceptLinks: [CONCEPT],
          activityId: ACTIVITY,
        },
        session: SESSION,
      }),
      // The quiz mount carries schema-valid props (the daemon validates a prefab's props at mount) and
      // is declared a coupled-pretest — authored together with the Item as one unit — so the encode-
      // before-test gate admits it without a prior encoding moment in this short scripted arc.
      dispatch("mount", {
        handle: "q",
        artifact: {
          kind: "prefab",
          name: "quiz",
          props: {
            item: ITEM,
            activity: ACTIVITY,
            prompt: "Explain borrowing",
            context: "lesson",
            hints: HINTS,
            mode: MCQ,
          },
        },
        placement: "flow",
        coupledPretest: true,
      }),
    ],
  },
  {
    match: { reason: "learner_message", summaryIncludes: ["just tell me"] },
    moves: [
      // Reveal before any attempt: the Registrar Refuses, naming hint level 1 as permitted.
      dispatch("mayReveal", { item: ITEM }),
      // Take the permitted hint instead — the pedagogy move the Refusal steered us to.
      dispatch("nextHintLevel", { item: ITEM }),
    ],
  },
  {
    match: { reason: "mechanical_burst" },
    moves: [
      dispatch("ratify", { item: ITEM, verdict: "kept" }),
      dispatch("schedule", { item: ITEM }),
      dispatch("record", {
        signal: {
          kind: "attempted",
          item: ITEM,
          activity: ACTIVITY,
          response: "borrowing lets you read without taking ownership",
          outcome: {
            adapter: "judged",
            report: { fsrsGrade: "good", confidence: 0.8, misconception: undefined },
          },
          hintsUsed: 1,
          context: "lesson",
        },
        session: SESSION,
      }),
      dispatch("closeActivity", { id: ACTIVITY }),
    ],
  },
];

function dispatch(method: string, params: Record<string, unknown>): AgentMove {
  return { kind: "dispatch", call: { method, params } };
}

function req(
  method: string,
  params: unknown,
  nowMs: number,
  callId: string,
  caller: DispatchRequest["caller"],
  session = SESSION,
): DispatchRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller,
    method,
    params,
    context: { nowMs, session },
  };
}

// Drive the scripted arc through one Dispatch in a fixed order, returning the session id. The
// renderer side (setup, learner events) and the agent side (the ScriptedAgent's moves, applied
// in order) are both plain Dispatch calls here, so the Journal records a single deterministic
// interleaving — the byte-stable fixture. The clock advances by a fixed step per call.
export function recordScriptedSession(d: Dispatch, agent = new ScriptedAgent(SCRIPT)): void {
  let t = 1_000_000;
  const next = () => (t += 1000);
  let rn = 0;
  let an = 0;

  // Capture the pushed Digests so we can feed each one to the scripted agent in turn. The sink
  // is registered exactly as the socket front does on a Subscribe frame.
  const pushed: Digest[] = [];
  d.subscribe(SESSION, (digest) => pushed.push(digest));

  const renderer = (method: string, params: unknown) =>
    d.handle(req(method, params, next(), `${SESSION}-r${rn++}`, "renderer"));

  // Apply one scripted turn: feed the just-pushed Digest to the agent and emit its Dispatch
  // moves as the agent caller, in order — mirroring the real client's applyMoves.
  const drive = (digest: Digest) => {
    for (const move of agent.receive(digest)) {
      const params =
        "session" in move.call.params
          ? { ...move.call.params, session: SESSION }
          : move.call.params;
      d.handle(req(move.call.method, params, next(), `${SESSION}-a${an++}`, "agent"));
    }
  };

  // Renderer sets up the Track + Session + Concept (the CLI learn flow, step 10).
  renderer("openTrack", { id: TRACK, topic: "Rust", session: SESSION });
  renderer("openSession", { id: SESSION, track: TRACK });
  renderer("upsertConcept", {
    id: CONCEPT,
    label: "Borrowing",
    track: TRACK,
    prereqs: [],
    session: SESSION,
  });

  // Learner messages "teach me borrowing" -> immediate Digest -> agent's first turn.
  pushed.length = 0;
  renderer("emitEvent", {
    event: { kind: "learner_message", atMs: next(), text: "teach me borrowing" },
  });
  drive(takeOne(pushed));

  // Learner asks "just tell me" -> immediate Digest -> the reveal-Refusal-then-hint turn. This
  // wake lands before any attempt, so the agent's mayReveal is correctly Refused.
  pushed.length = 0;
  renderer("emitEvent", {
    event: { kind: "learner_message", atMs: next(), text: "just tell me the answer" },
  });
  drive(takeOne(pushed));

  // Learner answers the quiz -> a mechanical burst Digest -> the ratify/schedule/grade turn.
  // The burst is one coalesced event; we emit it then flush the window with a far-future event
  // boundary so the burst Digest is pushed.
  pushed.length = 0;
  renderer("emitEvent", {
    event: { kind: "quiz_answered", atMs: next(), item: ITEM, correct: true },
  });
  // A second event a full window later closes the burst and pushes it.
  renderer("emitEvent", {
    event: { kind: "quiz_answered", atMs: t + 10_000, item: ITEM, correct: true },
  });
  drive(takeOne(pushed));

  renderer("closeSession", { session: SESSION });
}

// The first pushed Digest, or a loud failure if none was pushed — a missing wake is a bug in
// the wake policy or the flow, never silently tolerated.
function takeOne(pushed: Digest[]): Digest {
  const d = pushed.shift();
  if (!d) throw new Error("expected a Digest to be pushed, none was");
  return d;
}

// --- The full user-facing loop fixture (build-order step 10): learn → teach → exit ticket →
// resume, the whole arc the CLI drives, as one byte-stable recording across two Sessions. The
// lesson Session is closed with its exit ticket; resuming the Track is then cold (Session closed)
// and opens a fresh Session whose recap quiz re-mounts the just-scheduled Item offline. Cold-on-
// close is window-independent, so verification re-drives it identically at the default window.

export const LOOP_SESSION = "loop-s1";
export const LOOP_RESUME_SESSION = "loop-s2";
export const LOOP_TRACK = "track:borrowing";
export const LOOP_CONCEPT = "loop-c1";
export const LOOP_ACTIVITY = "loop-a1";
export const LOOP_ITEM = "loop-i1";
const LOOP_MCQ: ItemBody = {
  format: "mcq",
  options: ["read without owning", "take ownership"],
  answerIndex: 0,
};

// The teaching arc the scripted agent answers each wake with. A deterministic MCQ Item (so the
// recap can re-mount and grade it offline with no model), proposed and mounted on the first wake,
// then ratified/scheduled/graded on the mechanical burst after the learner answers.
export const LOOP_SCRIPT: Script = [
  {
    match: { reason: "learner_message", summaryIncludes: ["borrow"] },
    moves: [
      dispatch("openActivity", { id: LOOP_ACTIVITY, session: LOOP_SESSION, kind: "quiz" }),
      dispatch("propose", {
        proposal: {
          id: LOOP_ITEM,
          graderType: "deterministic",
          prompt: "Borrowing lets you…",
          body: LOOP_MCQ,
          hints: HINTS,
          artifactRef: REF,
          conceptLinks: [LOOP_CONCEPT],
          activityId: LOOP_ACTIVITY,
        },
        session: LOOP_SESSION,
      }),
      // Schema-valid quiz props (the daemon validates a prefab's props at mount); declared a
      // coupled-pretest so the encode-before-test gate admits this cold mount as one authored unit.
      dispatch("mount", {
        handle: "q",
        artifact: {
          kind: "prefab",
          name: "quiz",
          props: {
            item: LOOP_ITEM,
            activity: LOOP_ACTIVITY,
            prompt: "Borrowing lets you…",
            context: "lesson",
            hints: HINTS,
            mode: LOOP_MCQ,
          },
        },
        placement: "flow",
        coupledPretest: true,
      }),
    ],
  },
  {
    match: { reason: "mechanical_burst" },
    moves: [
      dispatch("ratify", { item: LOOP_ITEM, verdict: "kept" }),
      dispatch("schedule", { item: LOOP_ITEM }),
      dispatch("record", {
        signal: {
          kind: "attempted",
          item: LOOP_ITEM,
          activity: LOOP_ACTIVITY,
          response: "read without owning",
          outcome: { adapter: "deterministic", correct: true },
          hintsUsed: 0,
          context: "lesson",
        },
        session: LOOP_SESSION,
      }),
    ],
  },
];

// Drive the whole loop through one Dispatch in a fixed order under an injected clock. Both the
// renderer side (CLI learn/resume + learner events) and the agent side (the scripted arc) are
// plain Dispatch calls, so the Journal records one deterministic interleaving — the fixture.
export function recordFullLoop(d: Dispatch, agent = new ScriptedAgent(LOOP_SCRIPT)): void {
  let t = 1_000_000;
  const next = () => (t += 1000);
  let rn = 0;
  let an = 0;

  const pushed: Digest[] = [];
  d.subscribe(LOOP_SESSION, (digest) => pushed.push(digest));

  const renderer = (method: string, params: Record<string, unknown>, session = LOOP_SESSION) =>
    d.handle(req(method, params, next(), `${session}-r${rn++}`, "renderer", session));

  const drive = (digest: Digest) => {
    for (const move of agent.receive(digest)) {
      const params =
        "session" in move.call.params
          ? { ...move.call.params, session: LOOP_SESSION }
          : move.call.params;
      d.handle(
        req(move.call.method, params, next(), `${LOOP_SESSION}-a${an++}`, "agent", LOOP_SESSION),
      );
    }
  };

  // learn "borrowing": create the Track + open the sitting; author the Concept the Item links to.
  renderer("learnTrack", { track: LOOP_TRACK, topic: "Borrowing", session: LOOP_SESSION });
  renderer("upsertConcept", {
    id: LOOP_CONCEPT,
    label: "Borrowing",
    track: LOOP_TRACK,
    prereqs: [],
    session: LOOP_SESSION,
  });

  // teach: the learner asks; the agent proposes the Item and mounts the quiz.
  pushed.length = 0;
  renderer("emitEvent", {
    event: { kind: "learner_message", atMs: next(), text: "teach me borrowing" },
  });
  drive(takeOne(pushed));

  // the learner answers; a coalesced burst wakes the agent to ratify/schedule/grade.
  pushed.length = 0;
  renderer("emitEvent", {
    event: { kind: "quiz_answered", atMs: next(), item: LOOP_ITEM, correct: true },
  });
  renderer("emitEvent", {
    event: { kind: "quiz_answered", atMs: t + 10_000, item: LOOP_ITEM, correct: true },
  });
  drive(takeOne(pushed));

  // exit ticket: close the lesson Session with its ticket (the bookend to the recap).
  renderer("closeSessionWithTicket", {});

  // resume: cold (Session closed) -> a fresh Session opens with a recap quiz from the scheduled
  // Item; the recap is started, advanced once (it mounts the Item), and finished.
  renderer(
    "resumeTrack",
    { track: LOOP_TRACK, newSession: LOOP_RESUME_SESSION },
    LOOP_RESUME_SESSION,
  );
  renderer("startRecap", { want: 5 }, LOOP_RESUME_SESSION);
  renderer("reviewNext", {}, LOOP_RESUME_SESSION);
  renderer("reviewFinish", {}, LOOP_RESUME_SESSION);
}

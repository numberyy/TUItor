import { type DispatchResponse, PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "./client";
import { type Caller, describeResume, type FlowDeps, learn, resume, slugTrack } from "./flow";

// The tuitor CLI: a Dispatch client over the socket. v0.1's commands:
//   tuitor learn "<topic>"  — create-or-reopen the Track, run the Syllabus propose→ratify flow,
//                             then enter the lesson loop (doc 7 §1).
//   tuitor                  — resume: warm (restore the sitting) or cold (a fresh Session opening
//                             with a recap quiz), decided daemon-side against the warm window.
//   tuitor ping             — health check: one cheap Dispatch round-trip.
//   tuitor --help           — honest about what exists in this phase.
//
// The connect-or-spawn plumbing, the handshake, and the framing live in client.ts; this file is
// the command surface plus the socket Caller adapter the learn/resume flow runs over. The lesson
// loop itself (spawning the renderer, the daemon spawning the agent) is the live-TUI surface; in
// this phase the CLI drives the Track/Session/Syllabus setup and the resume decision — the
// mechanically-testable spine — and prints what it did.

// `tuitor ping`: prove the whole path is live without writing state — mayReveal on a non-existent
// item, which the Registrar answers with a structured Refusal.
export async function ping(env: Record<string, string | undefined> = process.env): Promise<void> {
  const conn = await connectOrSpawn(env);
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "ping",
    caller: "renderer",
    method: "mayReveal",
    params: { item: "__ping__" },
    context: { nowMs: 0 },
  });
  disconnect(conn);
  process.stdout.write(`tuitord ok (v${res.protocolVersion})\n`);
}

// The socket Caller: wraps the connection's request/response in the flow's seam. The CLI is the
// renderer-role caller (the learner side) for Track/Session/Syllabus setup; it assembles the full
// envelope, injecting the session into params for routes that declare it, exactly as the renderer
// client does. A counter-backed callId keeps the Journal keys stable.
function socketCaller(conn: Conn, session: string): Caller {
  let n = 0;
  return {
    send(method, params, nowMs): Promise<DispatchResponse> {
      const withSession = "session" in params ? { ...params, session } : params;
      return call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `${session}-c${n++}`,
        caller: "renderer",
        method,
        params: withSession,
        context: { nowMs, session },
      });
    },
  };
}

// The CLI's injected seams. The clock is the wall clock here (the CLI is a client, not daemon/
// harness logic — replay determinism rides the daemon's own journaled nowMs), and ids are minted
// stably: the Track from the topic slug, the Session from the clock so a sitting is unique.
function liveDeps(now: () => number = Date.now): FlowDeps {
  return {
    clock: now,
    trackId: slugTrack,
    sessionId: () => `sess:${now()}`,
  };
}

export async function runLearn(
  topic: string,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const deps = liveDeps();
  const session = deps.sessionId();
  const conn = await connectOrSpawn(env);
  const caller = socketCaller(conn, session);
  // Override sessionId so the Caller's session matches the one learn opens (one sitting, one id).
  const res = await learn(caller, topic, { ...deps, sessionId: () => session });
  disconnect(conn);
  process.stdout.write(
    `${res.reopened ? "reopened" : "started"} Track ${res.track} (session ${res.session})\n`,
  );
}

export async function runResume(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const deps = liveDeps();
  const newSession = deps.sessionId();
  const conn = await connectOrSpawn(env);
  // Resume needs a Track to re-enter; with no argument it resumes the most recently active one.
  // v0.1 has no multi-Track switcher (cut list), so the candidate id is the resume seed and the
  // daemon answers warm/cold against the latest Session it knows.
  const track = env.TUITOR_RESUME_TRACK ?? "track:default";
  const caller = socketCaller(conn, newSession);
  const plan = await resume(caller, track, { ...deps, sessionId: () => newSession });
  disconnect(conn);
  process.stdout.write(`${describeResume(plan)}\n`);
}

const HELP = `tuitor — agent-driven terminal learning (v0.1, pre-release)

usage:
  tuitor learn "<topic>"   create or reopen a Track and begin a lesson
  tuitor                   resume your last Track (warm within ~4h, else a cold recap)
  tuitor ping              check that the daemon is up
  tuitor --help            show this message

This is a pre-0.1 build: the loop exists (teach → record → review resurfaces), quizzes,
flashcards and code annotations render, and review runs offline with zero tokens. Not yet
here (by design): an editor pane, run_code, a command palette, generated UI, and source
ingestion. See docs/roadmap for what each version adds.
`;

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(HELP);
  } else if (cmd === "ping") {
    await ping();
  } else if (cmd === "learn") {
    const topic = process.argv[3];
    if (!topic) {
      process.stderr.write('usage: tuitor learn "<topic>"\n');
      process.exit(2);
    }
    await runLearn(topic);
  } else if (cmd === undefined) {
    await runResume();
  } else {
    process.stderr.write(`unknown command "${cmd}"\n`);
    process.stderr.write(HELP);
    process.exit(2);
  }
}

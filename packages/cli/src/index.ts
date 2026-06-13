#!/usr/bin/env bun
import {
  type DispatchResponse,
  type LibraryOverview,
  LibraryOverview as LibraryOverviewSchema,
  type OffloadingMetrics,
  OffloadingMetrics as OffloadingMetricsSchema,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { runLogin, runLoginFromCodex, runLogout, runWhoami } from "./auth";
import { runBless } from "./bless";
import { type Conn, call, connectOrSpawn, disconnect } from "./client";
import { type Caller, describeResume, type FlowDeps, learn, resume, slugTrack } from "./flow";
import { type LiveDeps, startLiveSession } from "./live";
import { runMcp } from "./mcp";
import { formatLibrary, formatStats } from "./stats";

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

// Spawn the per-session agent and run the live renderer in THIS process until the learner quits
// (design §4). Idempotent agent spawn (a no-op if one is already attached — resume calls it freely),
// then the live session: a renderer + Shell + the live driver subscribed to the session's Canvas
// pushes (live.ts reuses STEP A's startAgent route + STEP B's driver). `seed`, when given, emits an
// initial learner_message that wakes the agent immediately (doc 6 §4) so a fresh `learn` opens with
// the topic; resume omits it (warm restores the canvas via late-attach, cold's recap is the daemon's).
// On teardown the renderer closes; the daemon keeps running and the agent stops on session close.
// Screen mode for a live session. Default is alternate-screen: the whole tutoring UI (transcript,
// mounted lesson widgets, input, status footer) lives in one managed buffer, which is the robust
// mode for a widget-rich TUI — mounted scenes render in the viewport instead of being squeezed into
// the pinned footer region. Opt into split-footer (real terminal scrollback above a thin pinned
// footer) with TUITOR_SCREEN_MODE=split-footer; it suits a chat-only flow but does not lay out tall
// mounted widgets well yet.
function screenModeFromEnv(
  env: Record<string, string | undefined>,
): "alternate-screen" | "split-footer" {
  return env.TUITOR_SCREEN_MODE === "split-footer" ? "split-footer" : "alternate-screen";
}

async function runLiveSession(
  conn: Conn,
  session: string,
  seed: string | undefined,
  deps: LiveDeps = {},
): Promise<void> {
  await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: `${session}-agent`,
    caller: "renderer",
    method: "startAgent",
    params: { adapter: "pi" },
    context: { nowMs: (deps.clock ?? Date.now)(), session },
  });
  const live = await startLiveSession(conn, session, deps);
  if (seed !== undefined) {
    await live.client.call({
      method: "emitEvent",
      params: { event: { kind: "learner_message", atMs: (deps.clock ?? Date.now)(), text: seed } },
    });
  }
  await live.done;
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
  await learn(caller, topic, { ...deps, sessionId: () => session });
  // Seed the agent with the topic so a fresh lesson opens on it (the simpler honest path of design
  // §4: an initial learner_message, immediate-wake, over carrying the topic on the session).
  await runLiveSession(conn, session, `Teach me ${topic}`, { mode: screenModeFromEnv(env) });
  disconnect(conn);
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
  process.stdout.write(`${describeResume(plan)}\n`);
  // Resume the live session on the Session the daemon decided (warm re-attaches the same Session;
  // cold opened a fresh one inside the route — both carry it as `plan.session`). Warm's canvas comes
  // back via the late-attach snapshot; cold's recap is seeded daemon-side, so resume seeds no message.
  await runLiveSession(conn, plan.session, undefined, { mode: screenModeFromEnv(env) });
  disconnect(conn);
}

// `tuitor stats`: the offloading-health dashboard (v0.2; roadmap 02 §5, doc 8/D-9). One Dispatch
// read of plain numbers — immediate-reveal rate, mean hint depth, unassisted-success ratio — over
// all time, all Tracks. Printed honestly (no judgement copy); below the attempt floor it shows
// "not enough data yet" instead of a misleading rate. The agent is never involved; this reads the
// Registrar's own records.
export async function runStats(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  // The CLI is a client, so the window's upper bound is the wall clock; the daemon journals the
  // read against its own injected nowMs. All-time window (windowFromMs null), all Tracks (track
  // null) — v0.2 surfaces the raw cross-Track picture; per-Track and time-windowed views are tuning.
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "stats",
    caller: "renderer",
    method: "offloadingMetrics",
    params: { track: null, windowFromMs: null },
    context: { nowMs: Date.now() },
  });
  disconnect(conn);
  if (res.result.outcome !== "ok") {
    process.stderr.write(
      `stats unavailable: ${res.result.outcome === "refusal" ? res.result.refusal.reason : res.result.error.message}\n`,
    );
    process.exit(1);
  }
  const metrics: OffloadingMetrics = OffloadingMetricsSchema.parse(res.result.value);
  process.stdout.write(`${formatStats(metrics)}\n`);
}

// `tuitor library`: the component-library reuse metric (M4; v0.3 prereqs §5 — the library does not ship
// without the metric). One Dispatch read of the per-component counters, formatted as the reuse view. The
// agent is never involved; this reads the library's own counters.
export async function runLibrary(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  const now = Date.now();
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "library",
    caller: "renderer",
    method: "libraryOverview",
    params: {},
    context: { nowMs: now },
  });
  disconnect(conn);
  if (res.result.outcome !== "ok") {
    process.stderr.write(
      `library unavailable: ${res.result.outcome === "refusal" ? res.result.refusal.reason : res.result.error.message}\n`,
    );
    process.exit(1);
  }
  const overview: LibraryOverview = LibraryOverviewSchema.parse(res.result.value);
  process.stdout.write(`${formatLibrary(overview, now)}\n`);
}

const HELP = `tuitor — agent-driven terminal learning (v0.2-dev, pre-release)

usage:
  tuitor learn "<topic>"   create or reopen a Track and begin a lesson
  tuitor                   resume your last Track (warm within ~4h, else a cold recap)
  tuitor stats             show your offloading-health numbers
  tuitor library           show the component library's reuse metric (uses, crashes, reuse/day)
  tuitor bless <id>        review a Generated Component's source and bless it into the library
  tuitor login             sign in to Codex (ChatGPT) for the agent loop (browser approval)
  tuitor login --from-codex import the Codex CLI's own login (~/.codex/auth.json)
  tuitor logout            remove the stored Codex credential
  tuitor whoami            show whether a Codex credential is present (never the token)
  tuitor mcp               run the experimental learner-model MCP server (stdio)
  tuitor ping              check that the daemon is up
  tuitor --help            show this message

This is a pre-release build: the loop exists (teach → record → review resurfaces), quizzes,
flashcards, code annotations and live Scenes render, an editor pane + run_code grade code by
execution, and review runs offline with zero tokens. The MCP surface is experimental. See
docs/roadmap for what each version adds.
`;

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(HELP);
  } else if (cmd === "ping") {
    await ping();
  } else if (cmd === "stats") {
    await runStats();
  } else if (cmd === "library") {
    await runLibrary();
  } else if (cmd === "bless") {
    const id = process.argv[3];
    if (!id) {
      process.stderr.write("usage: tuitor bless <component-id>\n");
      process.exit(2);
    }
    await runBless(id);
  } else if (cmd === "login") {
    if (process.argv[3] === "--from-codex") {
      await runLoginFromCodex();
    } else {
      await runLogin();
    }
  } else if (cmd === "logout") {
    runLogout();
  } else if (cmd === "whoami") {
    runWhoami();
  } else if (cmd === "mcp") {
    await runMcp();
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

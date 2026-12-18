#!/usr/bin/env bun
import { createCliRenderer } from "@opentui/core";
import { runConceptMap, runDashboard } from "@tuitor/renderer";
import { type DispatchResponse, PROTOCOL_VERSION, SkillMap, TrackSummary } from "@tuitor/schemas";
import { runLogin, runLogout, runWhoami, tutorConfiguredOrReport } from "./auth";
import { type Conn, call, connectOrSpawn, disconnect } from "./client";
import { runDoctor } from "./doctor";
import {
  askClosingLine,
  type Caller,
  type FlowDeps,
  learn,
  nearDuplicateTrack,
  settleAsk,
  slugTrack,
  titleTrack,
} from "./flow";
import { type LiveDeps, startLiveSession } from "./live";
import { runMcp } from "./mcp";
import { type ReviewDeps, startReviewSession } from "./review";
import { runStop } from "./stop";

// The tuitor CLI: the command surface, a Dispatch client over the daemon socket. The connect-or-spawn
// plumbing, the handshake and the framing live in client.ts; the learn/ask flow runs over the socket
// Caller adapter below.

// `tuitor ping`: prove the whole path is live without writing state — one read round-trip.
export async function ping(env: Record<string, string | undefined> = process.env): Promise<void> {
  const conn = await connectOrSpawn(env);
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "ping",
    caller: "renderer",
    method: "tracks",
    params: {},
    context: { nowMs: 0 },
  });
  disconnect(conn);
  process.stdout.write(`tuitord ok (v${res.protocolVersion})\n`);
}

// The socket Caller: wraps the connection's request/response in the flow's seam. The CLI is the
// renderer-role caller (the learner side) for Track/Session setup; it assembles the full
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

// The why-line for a non-ok Dispatch result: a Refusal's reason or an InternalError's message.
// The non-ok command paths print these identically, so the extraction lives here once.
function reasonOf(r: DispatchResponse["result"]): string {
  return r.outcome === "refusal" ? r.refusal.reason : r.outcome === "error" ? r.error.message : "";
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

// Screen mode for a live session. Default is alternate-screen: the whole tutoring UI (transcript,
// code editor, input, status footer) lives in one managed buffer. Opt into split-footer (real
// terminal scrollback above a thin pinned footer) with TUITOR_SCREEN_MODE=split-footer.
function screenModeFromEnv(
  env: Record<string, string | undefined>,
): "alternate-screen" | "split-footer" {
  return env.TUITOR_SCREEN_MODE === "split-footer" ? "split-footer" : "alternate-screen";
}

// Spawn the per-session agent and run the live renderer in THIS process until the learner quits.
// Idempotent agent spawn (a no-op if one is already attached), then the live session: a renderer +
// Shell + the live driver subscribed to the session's pushes. A `teach` sitting needs no opening
// message: the agent takes the turn the Track is owed as soon as it starts. An `ask` sitting sends the
// learner's question as its `opening`, through the composer's own path. On teardown the renderer
// closes; the daemon keeps running and the agent stops on session close.
async function runLiveSession(
  conn: Conn,
  session: string,
  opening: string | undefined,
  env: Record<string, string | undefined>,
  deps: LiveDeps = {},
  // Honest one-liners shown in the opening frame — the near-duplicate steering notice ("matches your
  // existing track … resuming it"), so a steered learn never silently lands the learner somewhere they
  // didn't ask for. Transient transcript lines (Shell.showNotice).
  notices: string[] = [],
): Promise<void> {
  // Pre-flight before spawning the agent and opening the alt-screen (v0.5 first-run robustness): if
  // the tutor provider does not resolve, fail loud with the actionable setup message and exit — a
  // never-configured learner gets clear guidance here instead of a daemon child that crash-loops and
  // a frame frozen at "tutor is thinking". The check reads the SAME data dir the daemon's child will.
  if (!tutorConfiguredOrReport(env)) {
    disconnect(conn);
    process.exit(1);
  }
  await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: `${session}-agent`,
    caller: "renderer",
    method: "startAgent",
    params: { adapter: "model" },
    context: { nowMs: (deps.clock ?? Date.now)(), session },
  });
  const live = await startLiveSession(conn, session, deps);
  for (const notice of notices) live.shell.showNotice(notice, "info");
  if (opening !== undefined) await live.lesson.submit(opening);
  await live.done;
}

export async function runLearn(
  topic: string,
  env: Record<string, string | undefined> = process.env,
  opts: { mastery?: boolean } = {},
): Promise<void> {
  // Pre-flight BEFORE opening the daemon or writing anything: a never-configured learner gets the
  // actionable setup message and exits here, so a failed first run leaves no orphaned, never-started
  // Track behind (runLiveSession re-checks, but only after `learn` has written the Track).
  if (!tutorConfiguredOrReport(env)) process.exit(1);
  const deps = liveDeps();
  const session = deps.sessionId();
  const conn = await connectOrSpawn(env);
  const caller = socketCaller(conn, session);
  // Posture "teach": the Socratic loop. `--mastery` aims for level 5 instead of 4.
  const opened = await learn(
    caller,
    topic,
    { ...deps, sessionId: () => session },
    "teach",
    opts.mastery ? 5 : undefined,
  );
  await runLiveSession(
    conn,
    session,
    undefined,
    env,
    { mode: screenModeFromEnv(env) },
    opened.steered ? [steeringNotice(opened.steered)] : [],
  );
  disconnect(conn);
}

// The honest opening-frame line for a steered learn: names the existing Track (by its clean display
// title — the stored topic may still be a raw legacy prompt) and states plainly that no new Track was
// created. One place, shared by learn and ask, so the wording cannot drift between the two verbs.
function steeringNotice(steered: { track: string; topic: string }): string {
  return `close match: resuming your existing track "${titleTrack(steered.topic)}" instead of starting a new one`;
}

// `tuitor ask "<question>"`: the QUICK posture (G1). The session opens with posture "answer", so the
// agent answers in a plain chat and records nothing — no plan, no levels. Reuses the whole learn+live
// machinery (same Track/Session/live screen), differing only in the posture and the opening question,
// which goes through the composer's own path.
export async function runAsk(
  question: string,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (!tutorConfiguredOrReport(env)) process.exit(1);
  const deps = liveDeps();
  const session = deps.sessionId();
  const conn = await connectOrSpawn(env);
  const caller = socketCaller(conn, session);
  // The Track opens on the question itself (slugged like any topic), with posture "answer" stored on the
  // Session. Same session id the Caller uses (one sitting, one id).
  const opened = await learn(caller, question, { ...deps, sessionId: () => session }, "answer");
  // A steered ask (the question near-matched an existing Track) says so in the opening frame, same as
  // learn.
  await runLiveSession(
    conn,
    session,
    question,
    env,
    { mode: screenModeFromEnv(env) },
    opened.steered ? [steeringNotice(opened.steered)] : [],
  );
  // The "records nothing" promise, kept structurally: a quick ask that stayed a quick answer leaves NO
  // Track residue (settleAsk deletes the freshly-minted, memory-empty Track; an escalated or steered
  // ask keeps it — see flow.ts). Then the concrete conversion affordance: the closing line names the
  // exact `tuitor learn "<topic>"` to run, so the teach offer outlives the alt-screen as a command
  // the learner can act on, not just in-session prose.
  const settled = await settleAsk(caller, opened, { ...deps, sessionId: () => session });
  disconnect(conn);
  process.stdout.write(`${askClosingLine(question, settled, opened.steered?.topic)}\n`);
}

// Re-enter a specific Track: open a fresh Session on it and run the live screen. The lesson comes back
// from the record: the screen pulls the Track's state, and the agent takes the turn the Track is owed,
// if any. Shared by home (the learner picked the Track), `tuitor model` and `tuitor resume`.
async function resumeTrackLive(
  conn: Conn,
  env: Record<string, string | undefined>,
  track: string,
): Promise<void> {
  const session = liveDeps().sessionId();
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: `${session}-open`,
    caller: "renderer",
    method: "openSession",
    params: { id: session, track },
    context: { nowMs: Date.now(), session },
  });
  if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
  await runLiveSession(conn, session, undefined, env, { mode: screenModeFromEnv(env) });
}

// Bare `tuitor`: the home screen. Paint the learner's courses (overall level + due cards), let them
// pick one, and re-enter it. With nothing learned yet, print the one-liner to start rather than an
// empty screen. The home renderer is fully destroyed (even if the picker throws) before the live
// Session opens its own — one renderer owns the terminal at a time.
export async function runHome(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const tracks = await fetchTracks(conn);
    if (tracks.length === 0) {
      process.stdout.write('Nothing yet — run  tuitor learn "<topic>"  to start.\n');
      return;
    }
    const renderer = await createCliRenderer({ exitOnCtrlC: false });
    let track: string | undefined;
    try {
      track = await runDashboard(renderer, tracks);
    } finally {
      renderer.destroy();
    }
    if (track !== undefined) await resumeTrackLive(conn, env, track);
  } catch (e) {
    process.stderr.write(`couldn't open home: ${(e as Error).message}\n`);
  } finally {
    disconnect(conn);
  }
}

// Every Track, newest first: what home lists, and the first is what `tuitor model`, `review` and
// `resume` re-enter with no argument.
async function fetchTracks(conn: Conn): Promise<TrackSummary[]> {
  const now = Date.now();
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "tracks",
    caller: "renderer",
    method: "tracks",
    params: {},
    context: { nowMs: now },
  });
  if (res.result.outcome !== "ok") {
    throw new Error(`could not read your courses (${reasonOf(res.result)})`);
  }
  return TrackSummary.array().parse(res.result.value);
}

// The Track a `tuitor model` argument names: a Track id, or a topic as typed ("binary search") — the
// same match `tuitor learn` uses to steer into an existing Track.
export function trackNamed(
  arg: string,
  tracks: { id: string; topic: string }[],
): string | undefined {
  return (
    tracks.find((t) => t.id === arg || t.id === slugTrack(arg)) ?? nearDuplicateTrack(arg, tracks)
  )?.id;
}

// `tuitor model [topic]`: a course's skill map (spec 12 §6.4) — levels 0–5, due cards, misconceptions.
// The argument is a topic or a Track id; with none, the most recent Track. A course with no plan yet
// prints one line and boots no screen. Enter continues the course (the screen renderer is fully
// destroyed before the live Session opens its own).
export async function runModel(
  arg: string | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const tracks = await fetchTracks(conn);
    const track = arg === undefined ? tracks[0]?.id : trackNamed(arg, tracks);
    if (track === undefined) {
      const known = tracks.map((t) => `  ${titleTrack(t.topic)}`).join("\n");
      process.stdout.write(
        arg === undefined || tracks.length === 0
          ? 'Nothing mapped yet — run  tuitor learn "<topic>"  to start.\n'
          : `No course matches "${arg}". Your courses:\n${known}\n`,
      );
      return;
    }
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "model",
      caller: "renderer",
      method: "skillMap",
      params: { track },
      context: { nowMs: Date.now() },
    });
    if (res.result.outcome !== "ok") {
      process.stderr.write(`model unavailable: ${reasonOf(res.result)}\n`);
      return;
    }
    const map = SkillMap.parse(res.result.value);
    if (map.overall === undefined) {
      // With no argument, name the courses that do have a map, so the next move is a copy-paste.
      const mapped = arg === undefined ? tracks.filter((t) => t.overall !== undefined) : [];
      process.stdout.write(
        mapped.length > 0
          ? `Nothing mapped in ${titleTrack(map.topic)} (your most recent course) yet. Courses with a skill map:\n` +
              `${mapped.map((t) => `  ${titleTrack(t.topic)}`).join("\n")}\n` +
              `Run  tuitor model "<topic>"  to open one.\n`
          : `Nothing mapped in ${titleTrack(map.topic)} yet — continue the course to build it up.\n`,
      );
      return;
    }
    const renderer = await createCliRenderer({ exitOnCtrlC: false });
    let resume = false;
    try {
      resume = await runConceptMap(renderer, map);
    } finally {
      renderer.destroy();
    }
    if (resume) await resumeTrackLive(conn, env, track);
  } catch (e) {
    process.stderr.write(`couldn't open model: ${(e as Error).message}\n`);
  } finally {
    disconnect(conn);
  }
}

export async function runResume(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    // Resolve the Track to re-enter: an explicit override, else the newest-created Track (resolved
    // daemon-side, the same as `tuitor model`). NOT a hardcoded "track:default" — that never matched a
    // real learner's Track, so bare `tuitor resume` always refused.
    const track = env.TUITOR_RESUME_TRACK ?? (await fetchTracks(conn))[0]?.id;
    if (track === undefined) {
      process.stdout.write('Nothing to resume yet — run  tuitor learn "<topic>"  to start.\n');
      return;
    }
    await resumeTrackLive(conn, env, track);
  } catch (e) {
    process.stderr.write(`couldn't resume: ${(e as Error).message}\n`);
  } finally {
    disconnect(conn);
  }
}

// `tuitor review`: the due cards, offline, with zero tokens (spec 12 §6.5; review.ts). A sessionless
// dueCards read first, so an empty queue prints one line and never opens the alternate screen. The
// review session row needs a Track, so it binds to the most recent one; the cards come from every
// Track.
const NOTHING_DUE = "Nothing due right now — your review queue is empty.";

export async function runReview(
  env: Record<string, string | undefined> = process.env,
  // The injected seams for tests — the same ReviewDeps startReviewSession takes, so a test can stand a
  // poisoned makeRenderer in and PROVE the empty-queue path never boots the alternate screen.
  deps: ReviewDeps = {},
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const track = env.TUITOR_RESUME_TRACK ?? (await fetchTracks(conn))[0]?.id;
    if (track === undefined) {
      process.stdout.write('Nothing to review yet — run  tuitor learn "<topic>"  to start.\n');
      return;
    }
    const now = Date.now();
    const due = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "review-preflight",
      caller: "renderer",
      method: "dueCards",
      params: {},
      context: { nowMs: now },
    });
    if (due.result.outcome !== "ok") {
      process.stderr.write(`couldn't review: ${reasonOf(due.result)}\n`);
      return;
    }
    if ((due.result.value as unknown[]).length === 0) {
      process.stdout.write(`${NOTHING_DUE}\n`);
      return;
    }
    const review = await startReviewSession(conn, track, {
      mode: screenModeFromEnv(env),
      ...deps,
    });
    const tally = await review.done;
    process.stdout.write(
      `Review done: ${tally.reviewed} of ${review.queued} card(s), ${tally.right} right — zero tokens.\n`,
    );
  } catch (e) {
    process.stderr.write(`couldn't review: ${(e as Error).message}\n`);
  } finally {
    disconnect(conn);
  }
}

// `tuitor forget <track> [--yes]`: delete a Track and everything under it (v0.5 DATA-OWNERSHIP: own your
// data). A destructive op must be SAFE, so without --yes this is a DRY RUN: it counts what WOULD be
// removed (countTrack, deleting nothing), then tells the learner to re-run with --yes. WITH --yes it
// calls forgetTrack and prints the counts removed. A missing Track is the route's structured Refusal
// printed as a clean one-liner — never a crash. The `<track>` arg is passed RAW (like model) — a real
// track: id resolves, re-slugging it would match no Track.
type TrackCounts = { concepts: number; turns: number; sessions: number };

export async function runForget(
  track: string | undefined,
  yes: boolean,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (!track) {
    process.stderr.write("usage: tuitor forget <track> [--yes]\n");
    process.exit(2);
    return;
  }
  const conn = await connectOrSpawn(env);
  if (!yes) {
    // DRY RUN: ask countTrack for the EXACT counts a real forget would remove (the same population the
    // cascade deletes), deleting nothing. A missing Track is a Refusal -> "nothing to forget".
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "forget-preview",
      caller: "renderer",
      method: "countTrack",
      params: { track },
      context: { nowMs: Date.now() },
    });
    disconnect(conn);
    if (res.result.outcome === "refusal") {
      process.stdout.write(`nothing to forget — no track ${track}\n`);
      return;
    }
    if (res.result.outcome !== "ok") {
      process.stderr.write(`forget unavailable: ${res.result.error.message}\n`);
      process.exit(1);
    }
    const { concepts, turns, sessions } = res.result.value as TrackCounts;
    process.stdout.write(
      `would forget ${track} (${concepts} concepts, ${turns} turns, ${sessions} sessions). Re-run with --yes to delete.\n`,
    );
    return;
  }
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "forget",
    caller: "renderer",
    method: "forgetTrack",
    params: { track },
    context: { nowMs: Date.now() },
  });
  disconnect(conn);
  if (res.result.outcome !== "ok") {
    // A missing Track is the route's structured Refusal — print its reason as a clean one-liner.
    process.stderr.write(`${reasonOf(res.result)}\n`);
    process.exit(1);
  }
  const { concepts, turns, sessions } = res.result.value as TrackCounts;
  process.stdout.write(
    `forgot ${track} (${concepts} concepts, ${turns} turns, ${sessions} sessions)\n`,
  );
}

const HELP = `tuitor — a Socratic tutor in your terminal (pre-release — \`tuitor --version\`)

usage:
  tuitor                   home: your courses (overall level + due cards); pick one to continue
  tuitor learn "<topic>" [--mastery]  start or continue a course (--mastery: aim for level 5)
  tuitor ask "<question>"  a quick answer in plain text; ask follow-ups; records nothing
  tuitor resume            continue your most recent course
  tuitor review            review your due cards offline, with zero tokens (no tutor needed)
  tuitor model [topic]     a course's skill map: each concept's level 0–5, due cards, misconceptions
  tuitor forget <track> [--yes]  delete a course and everything under it (dry run without --yes)
  tuitor login             sign in to Codex (ChatGPT) for the tutor (browser approval)
  tuitor logout            remove the stored Codex credential
  tuitor whoami            show whether a Codex credential is present (never the token)
  tuitor doctor            check your terminal + tutor setup, and what to fix if anything's off
  tuitor mcp               run the read-only learner-model MCP server (stdio)
  tuitor ping              check that the daemon is up
  tuitor stop              stop the daemon for this data dir
  tuitor --version         print the version
  tuitor --help            show this message

A course: a placement test, then one question at a time on a 0–5 skill map, re-tests of
earlier questions, and a final test. Questions you answer with no help become cards for
\`tuitor review\`.
`;

if (import.meta.main) {
  // A failure the commands do not handle themselves (the daemon does not start, the connection is
  // lost) is one line for the learner, not a stack trace.
  try {
    const cmd = process.argv[2];
    if (cmd === "--help" || cmd === "-h" || cmd === "help") {
      process.stdout.write(HELP);
    } else if (cmd === "--version" || cmd === "-v" || cmd === "version") {
      // Read the version at runtime from this package's own package.json (relative to this module), so
      // it never drifts from the published version and needs no build-time JSON import.
      const pkg = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as {
        version: string;
      };
      process.stdout.write(`tuitor v${pkg.version}\n`);
    } else if (cmd === "ping") {
      await ping();
    } else if (cmd === "stop") {
      await runStop();
    } else if (cmd === "login") {
      await runLogin();
    } else if (cmd === "logout") {
      await runLogout();
    } else if (cmd === "whoami") {
      runWhoami();
    } else if (cmd === "doctor") {
      await runDoctor();
    } else if (cmd === "mcp") {
      await runMcp();
    } else if (cmd === "learn") {
      // The topic is the first non-flag positional, so a flag is never mistaken for a Track named
      // "--mastery".
      const rest = process.argv.slice(3);
      const mastery = rest.includes("--mastery");
      const topic = rest.find((a) => !a.startsWith("--"));
      if (!topic) {
        process.stderr.write('usage: tuitor learn "<topic>" [--mastery]\n');
        process.exit(2);
      }
      await runLearn(topic, process.env, { mastery });
    } else if (cmd === "ask") {
      // `tuitor ask "<question>"`: the quick-answer posture (G1). The question is the remaining args
      // joined, so an unquoted multi-word question still works (a bare `tuitor ask` with no question is a
      // usage error, never an empty Track).
      const question = process.argv.slice(3).join(" ").trim();
      if (!question) {
        process.stderr.write('usage: tuitor ask "<question>"\n');
        process.exit(2);
      }
      await runAsk(question);
    } else if (cmd === "resume") {
      await runResume();
    } else if (cmd === "review") {
      await runReview();
    } else if (cmd === "model") {
      await runModel(process.argv[3]);
    } else if (cmd === "forget") {
      // forget <track> [--yes]: the flag may appear before or after the track arg. The track is the
      // first non-flag positional; --yes anywhere arms the real delete (without it, a dry-run preview).
      const rest = process.argv.slice(3);
      const yes = rest.includes("--yes");
      // The track is the first NON-flag positional, so a stray flag (e.g. --force) is never mistaken for
      // a Track named "--force" on this destructive command.
      const track = rest.find((a) => !a.startsWith("--"));
      await runForget(track, yes);
    } else if (cmd === undefined) {
      await runHome();
    } else {
      process.stderr.write(`unknown command "${cmd}"\n`);
      process.stderr.write(HELP);
      process.exit(2);
    }
  } catch (err) {
    process.stderr.write(`tuitor: ${(err as Error).message}\n`);
    process.exit(1);
  }
}

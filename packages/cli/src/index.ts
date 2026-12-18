#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { createCliRenderer } from "@opentui/core";
import { type DashOverview, type DashTrack, runConceptMap, runDashboard } from "@tuitor/renderer";
import {
  type DispatchResponse,
  ExportItems,
  ExportState,
  type LibraryOverview,
  LibraryOverview as LibraryOverviewSchema,
  type OffloadingMetrics,
  OffloadingMetrics as OffloadingMetricsSchema,
  PROTOCOL_VERSION,
  type RetentionTrend,
  RetentionTrend as RetentionTrendSchema,
  SkillMap,
} from "@tuitor/schemas";
import { runLogin, runLoginFromCodex, runLogout, runWhoami, tutorConfiguredOrReport } from "./auth";
import { runBless } from "./bless";
import { type Conn, call, connectOrSpawn, disconnect } from "./client";
import { runDoctor } from "./doctor";
import { buildAnkiRows, toAnkiTsv, toJsonl } from "./export";
import {
  askClosingLine,
  type Caller,
  describeResume,
  type FlowDeps,
  learn,
  nearDuplicateTrack,
  resume,
  settleAsk,
  slugTrack,
  titleTrack,
} from "./flow";
import { buildLearnPlan } from "./ingestion";
import { runExtensions, runInstall } from "./install";
import { type LiveDeps, startLiveSession } from "./live";
import { runMcp } from "./mcp";
import { type ReviewDeps, startReviewSession } from "./review";
import { formatLibrary, formatStats } from "./stats";
import { runStop } from "./stop";
import { type AskTrust, applyIngestTrust, runTrust } from "./trust";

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

// Spawn the per-session agent and run the live renderer in THIS process until the learner quits
// (design §4). Idempotent agent spawn (a no-op if one is already attached — resume calls it freely),
// then the live session: a renderer + Shell + the live driver subscribed to the session's Canvas
// pushes (live.ts reuses STEP A's startAgent route + STEP B's driver). A `teach` sitting needs no
// opening message: the agent takes the turn the Track is owed as soon as it starts. An `ask` sitting
// sends the learner's question as its `opening`, through the composer's own path. On teardown the
// renderer closes; the daemon keeps running and the agent stops on session close.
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
  opening: string | undefined,
  env: Record<string, string | undefined>,
  deps: LiveDeps = {},
  // Honest one-liners shown in the opening frame — the near-duplicate steering notice ("matches your
  // existing track … resuming it"), so a steered learn never silently lands the learner somewhere they
  // didn't ask for. Transient transcript lines (Shell.showNotice), never Canvas state.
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
  opts: { trust?: boolean; ask?: AskTrust; mastery?: boolean } = {},
): Promise<void> {
  // Pre-flight BEFORE opening the daemon or writing anything: a never-configured learner gets the
  // actionable setup message and exits here, so a failed first run leaves no orphaned, never-started
  // Track behind (runLiveSession re-checks, but only after `learn` has written the Track).
  if (!tutorConfiguredOrReport(env)) process.exit(1);
  // Source ingestion (ADR-0023): if `topic` resolves to a readable local file, teach FROM it — the
  // Track opens on the file's human label (not the path), and ingesting an untrusted source makes the
  // session Restricted, capping the trust ladder at T2. A bare topic is unchanged (ingested:false →
  // byte-identical old path).
  const plan = buildLearnPlan(topic);
  const deps = liveDeps();
  const session = deps.sessionId();
  const conn = await connectOrSpawn(env);
  const caller = socketCaller(conn, session);
  // Override sessionId so the Caller's session matches the one learn opens (one sitting, one id).
  // Posture "teach" (G1): the Socratic loop. `--mastery` aims for level 5 instead of 4.
  const opened = await learn(
    caller,
    plan.label,
    { ...deps, sessionId: () => session },
    undefined,
    "teach",
    opts.mastery ? 5 : undefined,
  );
  if (plan.ingested && plan.path) {
    // The entry-trust decision (ADR-0027 slice 3). Default is RESTRICTED — but the learner can vouch
    // for the source: `--trust`, a remembered always-trust (persisted per-path, honored here), or the
    // interactive entry prompt. applyIngestTrust folds these together, persists a vouched path, and
    // restricts unless trusted (the daemon then surfaces the plain-English RESTRICTED notice in-frame).
    // All three routes it touches are renderer-only writes — a malicious file can never trust itself.
    await applyIngestTrust(
      caller,
      session,
      { path: plan.path, filename: plan.filename ?? topic },
      opts,
      deps.clock,
    );
  }
  // A steered learn (the topic near-matched an existing Track) says so in the opening frame — honest,
  // never silent. The Socratic loop does not give the model a file's text yet: say so too.
  await runLiveSession(conn, session, undefined, env, { mode: screenModeFromEnv(env) }, [
    ...(opened.steered ? [steeringNotice(opened.steered)] : []),
    ...(plan.ingested
      ? [`This version teaches "${plan.label}" without reading ${plan.filename ?? "the file"}.`]
      : []),
  ]);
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
// which goes through the composer's own path. Never file-ingestion (a question is not a source to
// teach FROM).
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
  const opened = await learn(
    caller,
    question,
    { ...deps, sessionId: () => session },
    undefined,
    "answer",
  );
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
  // The "no syllabus" promise, kept structurally: a quick ask that stayed a quick answer leaves NO
  // Track residue (settleAsk deletes the freshly-minted, memory-empty Track; an escalated or steered
  // ask keeps it — see flow.ts). Then the concrete conversion affordance: the closing line names the
  // exact `tuitor learn "<topic>"` to run, so the teach offer outlives the alt-screen as a command
  // the learner can act on, not just in-session prose.
  const settled = await settleAsk(caller, opened, { ...deps, sessionId: () => session });
  disconnect(conn);
  process.stdout.write(`${askClosingLine(question, settled, opened.steered?.topic)}\n`);
}

// Re-enter a specific Track: the daemon decides warm (re-attach the same Session) vs cold (a fresh
// Session seeded with a recap), and we open the live Session on whichever it returns. Shared by the
// bare-`tuitor` dashboard (the learner picked the Track) and `tuitor resume` (the default Track).
async function resumeTrackLive(
  conn: Conn,
  env: Record<string, string | undefined>,
  track: string,
): Promise<void> {
  const deps = liveDeps();
  const newSession = deps.sessionId();
  const caller = socketCaller(conn, newSession);
  const plan = await resume(caller, track, { ...deps, sessionId: () => newSession });
  process.stdout.write(`${describeResume(plan)}\n`);
  // Warm or cold, the lesson comes back from the record: the screen pulls the Track's state, and the
  // agent takes the turn the Track is owed, if any. Nothing is seeded.
  await runLiveSession(conn, plan.session, undefined, env, { mode: screenModeFromEnv(env) });
}

// Bare `tuitor`: the home dashboard (v0.4; ADR-0022). Paint the learner's Subjects → Tracks (overall
// level + due cards), let them pick one, and re-enter it. With nothing learned yet, print the one-liner to start
// rather than an empty screen. The dashboard renderer is fully destroyed before the live Session opens
// its own — one renderer owns the terminal at a time.
export async function runHome(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "home",
      caller: "renderer",
      method: "subjectOverview",
      params: { nowMs: Date.now() },
      context: { nowMs: Date.now() },
    });
    if (res.result.outcome !== "ok") {
      process.stderr.write(`home unavailable: ${reasonOf(res.result)}\n`);
      return;
    }
    const overview = res.result.value as DashOverview;
    const hasTracks =
      overview.subjects.some((s) => s.tracks.length > 0) || overview.ungrouped.length > 0;
    if (!hasTracks) {
      process.stdout.write('Nothing yet — run  tuitor learn "<topic>"  to start.\n');
      return;
    }
    // The dashboard renderer is fully destroyed (even if the picker throws) before the live Session
    // opens its own — one renderer owns the terminal at a time.
    const renderer = await createCliRenderer({ exitOnCtrlC: false });
    let track: string | undefined;
    try {
      track = await runDashboard(renderer, overview);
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

// The newest-CREATED Track, resolved daemon-side (global created_ms order) — what `tuitor model` /
// `tuitor resume` re-enter with no track arg. Resolving in the daemon (not by picking the first
// Subject's first Track from the overview) means a newer Track under an OLDER Subject is not hidden.
// Undefined when nothing has been learned yet, or the read refuses.
async function fetchMostRecentTrack(conn: Conn): Promise<string | undefined> {
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "most-recent-track",
    caller: "renderer",
    method: "mostRecentTrack",
    params: {},
    context: { nowMs: Date.now() },
  });
  if (res.result.outcome !== "ok") return undefined;
  return (res.result.value as { track: string | null }).track ?? undefined;
}

// Every Track on the home dashboard, flattened across Subjects + ungrouped, newest first within each.
async function fetchTracks(conn: Conn): Promise<DashTrack[]> {
  const now = Date.now();
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "tracks",
    caller: "renderer",
    method: "subjectOverview",
    params: { nowMs: now },
    context: { nowMs: now },
  });
  if (res.result.outcome !== "ok") {
    throw new Error(`could not read the track overview (${reasonOf(res.result)})`);
  }
  const overview = res.result.value as DashOverview;
  return [...overview.subjects.flatMap((s) => s.tracks), ...overview.ungrouped];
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
    const track = arg === undefined ? await fetchMostRecentTrack(conn) : trackNamed(arg, tracks);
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
    const track = env.TUITOR_RESUME_TRACK ?? (await fetchMostRecentTrack(conn));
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
    const track = env.TUITOR_RESUME_TRACK ?? (await fetchMostRecentTrack(conn));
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

// `tuitor stats`: the offloading-health dashboard (v0.2; roadmap 02 §5, doc 8/D-9). One Dispatch
// read of plain numbers — immediate-reveal rate, mean hint depth, unassisted-success ratio — over
// all time, all Tracks. Printed honestly (no judgement copy); below the attempt floor it prints one
// sparse block — what IS recorded and what unlocks the rates — instead of a misleading rate. The
// agent is never involved; this reads the Registrar's own records.
export async function runStats(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  // The CLI is a client, so the window's upper bound is the wall clock; the daemon journals the
  // read against its own injected nowMs. All-time window (windowFromMs null), all Tracks (track
  // null) — v0.2 surfaces the raw cross-Track picture; per-Track and time-windowed views are tuning.
  const now = Date.now();
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "stats",
    caller: "renderer",
    method: "offloadingMetrics",
    params: { track: null, windowFromMs: null },
    context: { nowMs: now },
  });
  if (res.result.outcome !== "ok") {
    disconnect(conn);
    process.stderr.write(`stats unavailable: ${reasonOf(res.result)}\n`);
    process.exit(1);
  }
  // The longitudinal learning-outcome signal (Phase 5b/5c) printed alongside the offloading snapshot:
  // N-day retention of taught Items + the unassisted-success trend over time — so effortful friction
  // reads as progress, not "feels worse". A second plain-numbers read, same all-time/all-Tracks scope.
  const trendRes = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "stats-trend",
    caller: "renderer",
    method: "retentionTrend",
    params: { track: null },
    context: { nowMs: now },
  });
  disconnect(conn);
  const metrics: OffloadingMetrics = OffloadingMetricsSchema.parse(res.result.value);
  const trend: RetentionTrend | undefined =
    trendRes.result.outcome === "ok"
      ? RetentionTrendSchema.parse(trendRes.result.value)
      : undefined;
  process.stdout.write(`${formatStats(metrics, trend)}\n`);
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
    process.stderr.write(`library unavailable: ${reasonOf(res.result)}\n`);
    process.exit(1);
  }
  const overview: LibraryOverview = LibraryOverviewSchema.parse(res.result.value);
  process.stdout.write(`${formatLibrary(overview, now)}\n`);
}

// `tuitor export anki [track] [outfile]`: the Anki export bridge (v0.4 ecosystem bridge). One Dispatch
// read of every scheduled Item (optionally one Track), then the CLI derives the Anki Basic-note rows
// (front/back/tags) and WRITES A LOCAL .txt the learner can File -> Import into Anki — Tab-separated, no
// library, no network egress (local-first: an export is a local file, never an upload). Items with no
// clean textual answer (code_task, explain_back) are skipped and the skipped COUNT is reported (never
// silently dropped). An empty export writes an empty file rather than crashing.
export async function runExport(
  trackArg: string | undefined,
  outfileArg: string | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "export-anki",
    caller: "renderer",
    method: "exportItems",
    // The arg is a Track id (as `tuitor model` and the model screen surface it, e.g. track:rust-ownership)
    // — passed RAW, NOT re-slugged: slugTrack would double-prefix a real id to track:track-... and match
    // no Track, silently exporting nothing. (runModel passes [track] raw too; they must agree.)
    params: trackArg ? { track: trackArg } : {},
    context: { nowMs: Date.now() },
  });
  disconnect(conn);
  if (res.result.outcome !== "ok") {
    process.stderr.write(`export unavailable: ${reasonOf(res.result)}\n`);
    process.exit(1);
  }
  const { items, labels } = ExportItems.parse(res.result.value);
  const { rows, skipped } = buildAnkiRows(items, labels);
  const outfile = outfileArg ?? "./tuitor-anki.txt";
  try {
    writeFileSync(outfile, toAnkiTsv(rows));
  } catch (e) {
    process.stderr.write(`export failed: cannot write ${outfile}: ${(e as Error).message}\n`);
    process.exit(1);
  }
  process.stdout.write(`exported ${rows.length} cards (skipped ${skipped}) to ${outfile}\n`);
}

// `tuitor export json [track] [outfile]`: the durable-state backup (v0.5 DATA-OWNERSHIP: own your data,
// local-first). One Dispatch read of the learner's raw rows (Tracks, Concepts, scheduled Items,
// grade_reports), then the CLI serializes them to JSONL — one kind-tagged JSON object per line — and
// WRITES A LOCAL file the learner named (default ./tuitor-export.jsonl). Zero network egress (local-first:
// an export is a local file, never an upload). An empty export writes an empty file rather than crashing;
// a bad path is a clean error, never a stack trace. The `[track]` arg is passed RAW (like model/export
// anki) — re-slugging a real track: id would match no Track and silently export nothing.
export async function runExportJson(
  trackArg: string | undefined,
  outfileArg: string | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "export-json",
    caller: "renderer",
    method: "exportState",
    params: trackArg ? { track: trackArg } : {},
    context: { nowMs: Date.now() },
  });
  disconnect(conn);
  if (res.result.outcome !== "ok") {
    process.stderr.write(`export unavailable: ${reasonOf(res.result)}\n`);
    process.exit(1);
  }
  const state = ExportState.parse(res.result.value);
  const outfile = outfileArg ?? "./tuitor-export.jsonl";
  const body = toJsonl(state);
  try {
    writeFileSync(outfile, body);
  } catch (e) {
    process.stderr.write(`export failed: cannot write ${outfile}: ${(e as Error).message}\n`);
    process.exit(1);
  }
  const records =
    state.subjects.length +
    state.tracks.length +
    state.concepts.length +
    state.items.length +
    state.grades.length;
  process.stdout.write(`exported ${records} records to ${outfile}\n`);
}

// `tuitor forget <track> [--yes]`: delete a Track and everything under it (v0.5 DATA-OWNERSHIP: own your
// data). A destructive op must be SAFE, so without --yes this is a DRY RUN: it reads the Track's state
// (exportState, deleting nothing) and prints what WOULD be removed, then tells the learner to re-run with
// --yes. WITH --yes it calls forgetTrack and prints the counts removed. A missing Track is the route's
// structured Refusal printed as a clean one-liner — never a crash. The `<track>` arg is passed RAW (like
// model/export) — a real track: id resolves, re-slugging it would match no Track.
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
    const { concepts, items, sessions } = res.result.value as {
      concepts: number;
      items: number;
      sessions: number;
    };
    process.stdout.write(
      `would forget ${track} (${concepts} concepts, ${items} items, ${sessions} sessions). Re-run with --yes to delete.\n`,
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
  const { concepts, items, sessions } = res.result.value as {
    concepts: number;
    items: number;
    sessions: number;
  };
  process.stdout.write(
    `forgot ${track} (${concepts} concepts, ${items} items, ${sessions} sessions)\n`,
  );
}

const HELP = `tuitor — agent-driven terminal learning (pre-release — \`tuitor --version\`)

usage:
  tuitor                   home: your Subjects → Tracks (overall level + due cards); pick one to continue
  tuitor ask "<question>"  a quick answer in plain text; ask follow-ups; records nothing
  tuitor learn "<topic>" [--mastery]  create or reopen a Track and begin a lesson (--mastery: aim for level 5)
  tuitor learn <file> [--trust]  teach from a local file; restricted by default, --trust to vouch for it
  tuitor trust --list      list the outside sources you've chosen to always trust
  tuitor trust --forget <path>  forget an always-trusted source
  tuitor resume            jump straight back into your last Track (warm within ~4h, else a cold recap)
  tuitor review            review your due cards offline, with zero tokens (no tutor needed)
  tuitor model [topic]     a course's skill map: each Concept's level 0–5, due cards, misconceptions
  tuitor stats             show your offloading-health numbers
  tuitor library           show the component library's reuse metric (uses, crashes, reuse/day)
  tuitor export anki [track] [outfile]  export your scheduled cards to an Anki-importable .txt (local file, no upload)
  tuitor export json [track] [outfile]  back up your durable learner state to JSONL (local file, no upload)
  tuitor forget <track> [--yes]  delete a Track and everything under it (dry-run preview without --yes)
  tuitor bless <id>        review a Generated Component's source and bless it into the library
  tuitor install <dir>     review an extension's manifest + import scan and install it (the trust act)
  tuitor extensions --list list the extensions you've installed (the install ledger)
  tuitor login             sign in to Codex (ChatGPT) for the agent loop (browser approval)
  tuitor login --from-codex import the Codex CLI's own login (~/.codex/auth.json)
  tuitor logout            remove the stored Codex credential
  tuitor whoami            show whether a Codex credential is present (never the token)
  tuitor doctor            check your terminal + tutor setup, and what to fix if anything's off
  tuitor mcp               run the learner-model MCP server (stdio; stable surface — see docs/STABILITY.md)
  tuitor ping              check that the daemon is up
  tuitor stop              stop the daemon for this data dir (reclaim a throwaway-dir dogfood daemon)
  tuitor --version         print the version
  tuitor --help            show this message

This is a pre-release build: the loop exists (teach → record → review resurfaces), quizzes,
flashcards, code annotations and live Scenes render, an editor pane + run_code grade code by
execution, and review runs offline with zero tokens. The learner-model MCP surface is stable (see
docs/STABILITY.md). See docs/roadmap for what each version adds.
`;

if (import.meta.main) {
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
  } else if (cmd === "install") {
    const dir = process.argv[3];
    if (!dir || dir.startsWith("--")) {
      process.stderr.write("usage: tuitor install <extension-dir>\n");
      process.exit(2);
    }
    await runInstall(dir);
  } else if (cmd === "extensions") {
    await runExtensions(process.argv.slice(3));
  } else if (cmd === "login") {
    if (process.argv[3] === "--from-codex") {
      await runLoginFromCodex();
    } else {
      await runLogin();
    }
  } else if (cmd === "logout") {
    await runLogout();
  } else if (cmd === "whoami") {
    runWhoami();
  } else if (cmd === "doctor") {
    await runDoctor();
  } else if (cmd === "mcp") {
    await runMcp();
  } else if (cmd === "learn") {
    // `--trust` may appear before or after the topic/file (ADR-0027 slice 3): vouch for the source so
    // the session opens Trusted. The topic is the first non-flag positional, so a stray flag is never
    // mistaken for a Track named "--trust".
    const rest = process.argv.slice(3);
    const trust = rest.includes("--trust");
    const mastery = rest.includes("--mastery");
    const topic = rest.find((a) => !a.startsWith("--"));
    if (!topic) {
      process.stderr.write('usage: tuitor learn "<topic>" [--mastery] [--trust]\n');
      process.exit(2);
    }
    await runLearn(topic, process.env, { trust, mastery });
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
  } else if (cmd === "trust") {
    // `tuitor trust --list` (default) / `tuitor trust --forget <path>`: manage the persisted
    // always-trust list (ADR-0027 slice 3).
    await runTrust(process.argv.slice(3));
  } else if (cmd === "resume") {
    await runResume();
  } else if (cmd === "review") {
    await runReview();
  } else if (cmd === "model") {
    await runModel(process.argv[3]);
  } else if (cmd === "export") {
    if (process.argv[3] === "anki") {
      await runExport(process.argv[4], process.argv[5]);
    } else if (process.argv[3] === "json") {
      await runExportJson(process.argv[4], process.argv[5]);
    } else {
      process.stderr.write(
        "usage: tuitor export anki [track] [outfile]  |  tuitor export json [track] [outfile]\n",
      );
      process.exit(2);
    }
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
}

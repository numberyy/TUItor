#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  type DispatchResponse,
  KnowledgeOverview,
  LearnerProfile,
  PROTOCOL_VERSION,
  SkillMap,
  TrackExport,
  TrackSummary,
} from "@tuitor/schemas";
import { createFileScope, extractUserUrls } from "@tuitor/tools";
import { runLogin, runLogout, runWhoami, tutorConfiguredOrReport } from "./auth";
import { type Conn, call, connectOrSpawn, disconnect, subscribeLive } from "./client";
import { formatTrackMarkdown } from "./export";
import {
  type Caller,
  type FlowDeps,
  learn,
  nearDuplicateTrack,
  needTerminal,
  okValue,
  slugTrack,
  titleTrack,
} from "./flow";
import { formatKnowledgeOverview, formatProfile } from "./profile";
import { loadSources, looksLikeGitRev, type SourceOptions } from "./sources";
import { runStop } from "./stop";

// The tuitor CLI: the command surface, a Dispatch client over the daemon socket. The connect-or-spawn
// plumbing, the handshake and the framing live in client.ts; the learn/ask flow runs over the socket
// Caller adapter below. The screen, the MCP library and doctor are slow to load, so only the commands
// that use them load them.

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
  if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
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

// The why-line for a non-ok Dispatch result: a Refusal's reason or an InternalError's message. The
// commands throw it, and the catch at the end of this file prints it.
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

// Spawn the per-session agent and run the live renderer in THIS process until the learner quits.
// Idempotent agent spawn (a no-op if one is already attached), then the live session: a renderer +
// Shell + the live driver subscribed to the session's pushes. A `teach` sitting needs no opening
// message: the agent takes the turn the Track is owed as soon as it starts. An `ask` sitting sends the
// learner's question as its `opening`, through the composer's own path. On teardown the renderer
// closes; the daemon keeps running and the agent stops on session close.
const EFFORTS = new Set(["off", "minimal", "low", "medium", "high"]);

function agentOverrides(
  env: Record<string, string | undefined>,
  opts: { model?: string; effort?: string } = {},
): Record<string, string> {
  const effort = opts.effort ?? env.TUITOR_AGENT_REASONING_EFFORT;
  if (effort !== undefined && effort.length > 0 && !EFFORTS.has(effort)) {
    throw new Error(`unknown effort "${effort}" — use one of: ${[...EFFORTS].join(", ")}`);
  }
  const provider = env.TUITOR_AGENT_PROVIDER;
  const model = opts.model ?? env.TUITOR_AGENT_MODEL;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}

function parseSessionArgs(
  args: string[],
  opts: {
    mastery?: boolean;
    sources?: boolean;
    focus?: boolean;
    out?: boolean;
    allowExec?: boolean;
  } = {},
): {
  words: string[];
  mastery: boolean;
  allowExec: boolean;
  focus?: string;
  model?: string;
  effort?: string;
  files: string[];
  dir?: string;
  diff?: string | true;
  maxKb?: number;
  out?: string;
} {
  const words: string[] = [];
  const files: string[] = [];
  let mastery = false;
  let allowExec = false;
  let focus: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let dir: string | undefined;
  let diff: string | true | undefined;
  let maxKb: number | undefined;
  let out: string | undefined;
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (literal) {
      words.push(arg);
      continue;
    }
    if (arg === "--") {
      literal = true;
    } else if (opts.mastery && arg === "--mastery") {
      mastery = true;
    } else if (opts.allowExec && arg === "--allow-exec") {
      allowExec = true;
    } else if (opts.focus && (arg === "--focus" || arg.startsWith("--focus="))) {
      focus = arg.includes("=") ? arg.slice("--focus=".length) : args[++i];
      if (!focus) throw new Error("missing value for --focus");
    } else if (opts.out && (arg === "--out" || arg.startsWith("--out="))) {
      out = arg.includes("=") ? arg.slice("--out=".length) : args[++i];
      if (!out) throw new Error("missing value for --out");
    } else if (arg === "--model" || arg.startsWith("--model=")) {
      model = arg.includes("=") ? arg.slice("--model=".length) : args[++i];
      if (!model) throw new Error("missing value for --model");
    } else if (arg === "--effort" || arg.startsWith("--effort=")) {
      effort = arg.includes("=") ? arg.slice("--effort=".length) : args[++i];
      if (!effort) throw new Error("missing value for --effort");
    } else if (opts.sources && (arg === "--file" || arg.startsWith("--file="))) {
      const value = arg.includes("=") ? arg.slice("--file=".length) : args[++i];
      if (!value) throw new Error("missing value for --file");
      files.push(value);
    } else if (opts.sources && (arg === "--dir" || arg.startsWith("--dir="))) {
      dir = arg.includes("=") ? arg.slice("--dir=".length) : args[++i];
      if (!dir) throw new Error("missing value for --dir");
    } else if (opts.sources && arg === "--diff") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--") && looksLikeGitRev(next)) {
        diff = next;
        i++;
      } else {
        diff = true;
      }
    } else if (opts.sources && arg.startsWith("--diff=")) {
      const value = arg.slice("--diff=".length);
      diff = value || true;
    } else if (opts.sources && (arg === "--max-kb" || arg.startsWith("--max-kb="))) {
      const raw = arg.includes("=") ? arg.slice("--max-kb=".length) : args[++i];
      const n = Number.parseInt(raw ?? "", 10);
      if (!Number.isFinite(n) || n < 1 || n > 56) {
        throw new Error(`--max-kb must be an integer between 1 and 56 (got "${raw ?? ""}")`);
      }
      maxKb = n;
    } else {
      words.push(arg);
    }
  }
  return { words, mastery, allowExec, focus, model, effort, files, dir, diff, maxKb, out };
}

async function runLiveSession(
  conn: Conn,
  session: string,
  opening: string | undefined,
  env: Record<string, string | undefined>,
  // Honest one-liners shown in the opening frame — the near-duplicate steering notice ("matches your
  // existing track … resuming it"), so a steered learn never silently lands the learner somewhere they
  // didn't ask for. Transient transcript lines (Shell.showNotice).
  notices: string[] = [],
  opts: { model?: string; effort?: string } = {},
): Promise<void> {
  const overrides = agentOverrides(env, opts);
  const effectiveEnv = {
    ...env,
    ...(overrides.model ? { TUITOR_AGENT_MODEL: overrides.model } : {}),
    ...(overrides.reasoningEffort
      ? { TUITOR_AGENT_REASONING_EFFORT: overrides.reasoningEffort }
      : {}),
  };
  // Home, `model` and `resume` come here with no check before: a learner with no setup reads how to make
  // one, and no screen opens.
  if (!tutorConfiguredOrReport(effectiveEnv)) {
    disconnect(conn);
    process.exit(1);
  }
  // The daemon stops a tutor process when the screen that subscribed to its session goes away, so the
  // subscription comes first: a command that ends before its screen opens leaves no process behind.
  subscribeLive(conn, session);
  await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: `${session}-agent`,
    caller: "renderer",
    method: "startAgent",
    params: overrides,
    context: { nowMs: Date.now(), session },
  });
  const { startLiveSession } = await import("./live");
  const live = await startLiveSession(conn, session);
  for (const notice of notices) live.shell.showNotice(notice, "info");
  if (opening !== undefined) await live.lesson.submit(opening);
  await live.done;
}

export async function runLearn(
  topic: string,
  env: Record<string, string | undefined> = process.env,
  opts: {
    mastery?: boolean;
    allowExec?: boolean;
    focus?: string;
    model?: string;
    effort?: string;
  } & SourceOptions = {},
): Promise<void> {
  // Pre-flight BEFORE opening the daemon or writing anything: with no terminal, or a learner with no
  // setup, or bad source paths, the command says why and ends here, leaving no empty Track behind.
  needTerminal();
  const overrides = agentOverrides(env, opts);
  const effectiveEnv = {
    ...env,
    ...(overrides.model ? { TUITOR_AGENT_MODEL: overrides.model } : {}),
    ...(overrides.reasoningEffort
      ? { TUITOR_AGENT_REASONING_EFFORT: overrides.reasoningEffort }
      : {}),
  };
  if (!tutorConfiguredOrReport(effectiveEnv)) process.exit(1);
  const cwd = process.cwd();
  // `--file` and `--diff` keep bounded inline `track_sources` (for 1-call `sourceRef` grounding).
  // `--dir` does NOT pre-stuff directory files into every turn's prompt; it registers an on-demand
  // `FileScope` so the tutor explores the repo via `search_files` + `read_file` with 0 upfront bloat.
  const hasInlineSources = (opts.files?.length ?? 0) > 0 || opts.diff !== undefined;
  const loaded = hasInlineSources
    ? loadSources({ files: opts.files, diff: opts.diff, maxKb: opts.maxKb })
    : undefined;

  let dirReal: string | undefined;
  let dirNotice: string | undefined;
  if (opts.dir !== undefined) {
    const absDir = resolve(cwd, opts.dir);
    const scope = createFileScope([absDir], cwd);
    dirReal = scope.dirs[0];
    if (!dirReal) {
      throw new Error(
        `--dir "${opts.dir}" does not exist, is not a directory, or is a blocked secret/system path`,
      );
    }
    dirNotice = `directory in scope for on-demand search_files/read_file: ${opts.dir}`;
  }

  const effectiveTopic = topic || loaded?.derivedTopic || (dirReal ? basename(dirReal) : "");
  if (!effectiveTopic) {
    throw new Error('give a topic or --file / --dir / --diff (e.g. tuitor learn "Binary search")');
  }

  // Local filesystem access comes ONLY from explicit `--file` / `--dir` flags (never auto-scraped
  // from topic prose, so asking "What is the difference between /etc and /home?" never opens them!).
  const allowedPaths = [
    ...(opts.files ?? []).map((f) => resolve(cwd, f)),
    ...(dirReal !== undefined ? [dirReal] : []),
  ];
  const allowedUrls = extractUserUrls([topic]);
  const deps = liveDeps();
  const session = deps.sessionId();
  const conn = await connectOrSpawn(env);
  const caller = socketCaller(conn, session);
  // Posture "teach": the Socratic loop. `--mastery` aims for level 5 instead of 4.
  const opened = await learn(
    caller,
    effectiveTopic,
    { ...deps, sessionId: () => session },
    opts.mastery ? 5 : undefined,
    loaded?.sources,
    { focusConcept: opts.focus, allowExec: opts.allowExec, allowedPaths, allowedUrls },
  );
  const notices = [
    ...(loaded ? [loaded.notice] : []),
    ...(dirNotice ? [dirNotice] : []),
    ...(opened.steered ? [steeringNotice(opened.steered)] : []),
  ];
  await runLiveSession(conn, session, undefined, env, notices, opts);
  disconnect(conn);
}

// The honest opening-frame line for a steered learn: names the existing Track (by its clean display
// title — the stored topic may still be a raw legacy prompt) and states plainly that no new Track was
// created. One place, shared by learn and ask, so the wording cannot drift between the two verbs.
function steeringNotice(steered: { track: string; topic: string }): string {
  return `close match: resuming your existing track "${titleTrack(steered.topic)}" instead of starting a new one`;
}

// `tuitor ask "<question>"`: the QUICK posture (G1). The session opens with posture "answer", so the
// agent answers in a plain chat and records nothing — no plan, no levels — on the live screen of a
// lesson; the question goes through the composer's own path.
export async function runAsk(
  question: string,
  env: Record<string, string | undefined> = process.env,
  opts: { model?: string; effort?: string } = {},
): Promise<void> {
  needTerminal();
  const overrides = agentOverrides(env, opts);
  const effectiveEnv = {
    ...env,
    ...(overrides.model ? { TUITOR_AGENT_MODEL: overrides.model } : {}),
    ...(overrides.reasoningEffort
      ? { TUITOR_AGENT_REASONING_EFFORT: overrides.reasoningEffort }
      : {}),
  };
  if (!tutorConfiguredOrReport(effectiveEnv)) process.exit(1);
  const deps = liveDeps();
  const session = deps.sessionId();
  const conn = await connectOrSpawn(env);
  const caller = socketCaller(conn, session);
  // The daemon keeps each Session under a Track, so the ask makes a Track of its own, new each time: an
  // open course is never the ask's (it would show the course's question), and the posture "answer"
  // records nothing in it. The daemon forgets it when the screen closes; the closing line names the
  // lesson to start.
  const track = `ask:${session}`;
  const title = titleTrack(question);
  const opened = { track, topic: title, session, posture: "answer" };
  okValue(await caller.send("learnTrack", opened, deps.clock()));
  await runLiveSession(conn, session, question, env, [], opts);
  disconnect(conn);
  process.stdout.write(
    `quick answer — nothing saved. Teach it properly: tuitor learn "${title}"\n`,
  );
}

// Re-enter a specific Track: open a fresh Session on it and run the live screen. The lesson comes back
// from the record: the screen pulls the Track's state, and the agent takes the turn the Track is owed,
// if any. Shared by home (the learner picked the Track), `tuitor model` and `tuitor resume`.
async function resumeTrackLive(
  conn: Conn,
  env: Record<string, string | undefined>,
  track: string,
  opts: { model?: string; effort?: string; allowExec?: boolean } = {},
): Promise<void> {
  const session = liveDeps().sessionId();
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: `${session}-open`,
    caller: "renderer",
    method: "openSession",
    params: { id: session, track, ...(opts.allowExec ? { allowExec: true } : {}) },
    context: { nowMs: Date.now(), session },
  });
  if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
  await runLiveSession(conn, session, undefined, env, [], opts);
}

// Bare `tuitor`: the home screen. Paint the learner's courses (overall level + due cards), let them
// pick one, and re-enter it. With nothing learned yet, print the one-liner to start rather than an
// empty screen.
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
    const { runDashboard } = await import("@tuitor/renderer");
    const { onScreen } = await import("./screen");
    const track = await onScreen((renderer) => runDashboard(renderer, tracks));
    if (track !== undefined) await resumeTrackLive(conn, env, track);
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
function trackNamed(arg: string, tracks: { id: string; topic: string }[]): string | undefined {
  return (
    tracks.find((t) => t.id === arg || t.id === slugTrack(arg)) ?? nearDuplicateTrack(arg, tracks)
  )?.id;
}

// `tuitor model [topic]`: a course's skill map (spec 12 §6.4) — levels 0–5, due cards, misconceptions.
// The argument is a topic or a Track id; with none, the most recent Track. A course with no plan yet
// prints one line and boots no screen. Enter continues the course.
async function runModel(
  arg: string | undefined,
  env: Record<string, string | undefined> = process.env,
  opts: { model?: string; effort?: string; allowExec?: boolean } = {},
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const tracks = await fetchTracks(conn);
    if (tracks.length === 0) {
      process.stdout.write('Nothing mapped yet — run  tuitor learn "<topic>"  to start.\n');
      return;
    }
    const track = arg === undefined ? tracks[0]?.id : trackNamed(arg, tracks);
    if (track === undefined) {
      const known = tracks.map((t) => `  ${titleTrack(t.topic)}`).join("\n");
      throw new Error(`no course matches "${arg}". Your courses:\n${known}`);
    }
    const fetchMap = async () => {
      const res = await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `model-${Date.now()}`,
        caller: "renderer",
        method: "skillMap",
        params: { track },
        context: { nowMs: Date.now() },
      });
      if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
      return SkillMap.parse(res.result.value);
    };
    let map = await fetchMap();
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
    const { runConceptMap } = await import("@tuitor/renderer");
    const { onScreen } = await import("./screen");
    while (true) {
      const act = await onScreen((renderer) => runConceptMap(renderer, map));
      if (!act) return;
      if (act.action === "remove") {
        const edited = await call(conn, {
          protocolVersion: PROTOCOL_VERSION,
          callId: `plan-${Date.now()}`,
          caller: "renderer",
          method: "updatePlan",
          params: { track, remove: act.concept },
          context: { nowMs: Date.now() },
        });
        if (edited.result.outcome !== "ok") throw new Error(reasonOf(edited.result));
        map = await fetchMap();
        continue;
      }
      if ((act.focusConcept ?? undefined) !== map.focusConcept) {
        const focused = await call(conn, {
          protocolVersion: PROTOCOL_VERSION,
          callId: `focus-${Date.now()}`,
          caller: "renderer",
          method: "setFocus",
          params: { track, concept: act.focusConcept },
          context: { nowMs: Date.now() },
        });
        if (focused.result.outcome !== "ok") throw new Error(reasonOf(focused.result));
      }
      await resumeTrackLive(conn, env, track, opts);
      return;
    }
  } finally {
    disconnect(conn);
  }
}

export async function runExport(
  arg: string | undefined,
  outPath: string | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const tracks = await fetchTracks(conn);
    if (tracks.length === 0) {
      process.stdout.write('Nothing to export yet — run  tuitor learn "<topic>"  to start.\n');
      return;
    }
    const track = arg === undefined ? tracks[0]?.id : trackNamed(arg, tracks);
    if (track === undefined) {
      const known = tracks.map((t) => `  ${titleTrack(t.topic)}`).join("\n");
      throw new Error(`no course matches "${arg}". Your courses:\n${known}`);
    }
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "export",
      caller: "renderer",
      method: "exportTrack",
      params: { track },
      context: { nowMs: Date.now() },
    });
    if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
    const data = TrackExport.parse(res.result.value);
    const md = formatTrackMarkdown(data);
    if (outPath !== undefined) {
      writeFileSync(outPath, md, "utf8");
      process.stdout.write(
        `exported "${titleTrack(data.topic)}" to ${outPath} (${data.cards.length} cards, zero tokens)\n`,
      );
    } else {
      process.stdout.write(md);
    }
  } finally {
    disconnect(conn);
  }
}

export async function runResume(
  env: Record<string, string | undefined> = process.env,
  opts: { model?: string; effort?: string; allowExec?: boolean } = {},
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const track = (await fetchTracks(conn))[0]?.id;
    if (track === undefined) {
      process.stdout.write('Nothing to resume yet — run  tuitor learn "<topic>"  to start.\n');
      return;
    }
    await resumeTrackLive(conn, env, track, opts);
  } finally {
    disconnect(conn);
  }
}

// `tuitor review`: the due cards, offline, with zero tokens (spec 12 §6.5; review.ts). A sessionless
// dueCards read first, so an empty queue prints one line and never opens the alternate screen. The
// review session row needs a Track, so it binds to the most recent one; the cards come from every
// Track.
const NOTHING_DUE = "Nothing due right now — your review queue is empty.";

async function runReview(
  env: Record<string, string | undefined> = process.env,
  allowExec = false,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const track = (await fetchTracks(conn))[0]?.id;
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
    if (due.result.outcome !== "ok") throw new Error(reasonOf(due.result));
    if ((due.result.value as unknown[]).length === 0) {
      process.stdout.write(`${NOTHING_DUE}\n`);
      return;
    }
    const { startReviewSession } = await import("./review");
    const review = await startReviewSession(conn, track, allowExec);
    const tally = await review.done;
    process.stdout.write(
      `Review done: ${tally.reviewed} of ${review.queued} card(s), ${tally.right} right — zero tokens.\n`,
    );
  } finally {
    disconnect(conn);
  }
}

// `tuitor forget "<course>" [--yes]`: delete a course and everything under it. Without --yes it deletes
// nothing: it prints what a delete would take. The name is the title that the screens show, or the id;
// a near match is never taken here, and two courses with one title are told apart by their ids.
type TrackCounts = { concepts: number; turns: number; sessions: number };

export async function runProfile(
  args: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const [sub, action, ...tail] = args;
    if (sub === "pref" && action === "add") {
      const rule = tail.join(" ").trim();
      if (!rule) throw new Error('usage: tuitor profile pref add "<rule>"');
      const res = await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: "pref-add",
        caller: "renderer",
        method: "savePreference",
        params: { scope: "global", rule },
        context: { nowMs: Date.now() },
      });
      if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
      const saved = res.result.value as { id: string; rule: string };
      process.stdout.write(`saved preference (${saved.id}): ${saved.rule}\n`);
      return;
    }
    if (sub === "pref" && (action === "rm" || action === "remove")) {
      const id = tail[0]?.trim();
      if (!id) throw new Error("usage: tuitor profile pref rm <id>");
      const res = await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: "pref-rm",
        caller: "renderer",
        method: "removePreference",
        params: { id },
        context: { nowMs: Date.now() },
      });
      if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
      process.stdout.write(`removed preference ${id}\n`);
      return;
    }
    if (sub === "anchor" && action === "add") {
      const [domain, ...summaryWords] = tail;
      const summary = summaryWords.join(" ").trim();
      if (!domain || !summary)
        throw new Error('usage: tuitor profile anchor add "<domain>" "<summary>"');
      const res = await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: "anchor-add",
        caller: "renderer",
        method: "saveAnchor",
        params: { domain, summary },
        context: { nowMs: Date.now() },
      });
      if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
      const saved = res.result.value as { id: string; domain: string; summary: string };
      process.stdout.write(`saved anchor (${saved.id}): ${saved.domain} — ${saved.summary}\n`);
      return;
    }
    if (sub === "anchor" && (action === "rm" || action === "remove")) {
      const id = tail[0]?.trim();
      if (!id) throw new Error("usage: tuitor profile anchor rm <id>");
      const res = await call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: "anchor-rm",
        caller: "renderer",
        method: "removeAnchor",
        params: { id },
        context: { nowMs: Date.now() },
      });
      if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
      process.stdout.write(`removed anchor ${id}\n`);
      return;
    }
    if (sub !== undefined) {
      throw new Error(
        'usage: tuitor profile [pref add "<rule>" | pref rm <id> | anchor add "<domain>" "<summary>" | anchor rm <id>]',
      );
    }
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "profile",
      caller: "renderer",
      method: "learnerProfile",
      params: {},
      context: { nowMs: Date.now() },
    });
    if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
    process.stdout.write(formatProfile(LearnerProfile.parse(res.result.value)));
  } finally {
    disconnect(conn);
  }
}

export async function runKnowledge(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "knowledge",
      caller: "renderer",
      method: "knowledgeOverview",
      params: {},
      context: { nowMs: Date.now() },
    });
    if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
    process.stdout.write(formatKnowledgeOverview(KnowledgeOverview.parse(res.result.value)));
  } finally {
    disconnect(conn);
  }
}

export async function runForget(
  name: string,
  yes: boolean,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    const tracks = await fetchTracks(conn);
    const named = tracks.filter(
      (t) => t.id === name || t.id === slugTrack(name) || titleTrack(t.topic) === titleTrack(name),
    );
    const [course] = named;
    if (course === undefined || named.length > 1) {
      const known = tracks.map((t) => `  ${titleTrack(t.topic)}  (${t.id})`).join("\n");
      throw new Error(
        `"${name}" is not the name of one course. ${known ? `Your courses:\n${known}` : "You have no courses yet"}`,
      );
    }
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "forget",
      caller: "renderer",
      method: yes ? "forgetTrack" : "countTrack",
      params: { track: course.id },
      context: { nowMs: Date.now() },
    });
    if (res.result.outcome !== "ok") throw new Error(reasonOf(res.result));
    const { concepts, turns, sessions } = res.result.value as TrackCounts;
    const what = `"${titleTrack(course.topic)}" (${concepts} concepts, ${turns} turns, ${sessions} sessions)`;
    process.stdout.write(
      yes ? `forgot ${what}\n` : `would forget ${what}. Re-run with --yes to delete.\n`,
    );
  } finally {
    disconnect(conn);
  }
}

const HELP = `tuitor — a Socratic tutor in your terminal (pre-release — \`tuitor --version\`)

usage:
  tuitor                   home: your courses (overall level + due cards); pick one to continue
  tuitor learn [topic] [--file <path>] [--dir <path>] [--diff [rev]] [--max-kb <n>] [--focus <concept>] [--allow-exec] [--mastery] [--model <id>] [--effort <level>]  start or continue a course
  tuitor ask "<question>" [--model <id>] [--effort <level>]             a quick answer in plain text; records nothing
  tuitor resume [--allow-exec] [--model <id>] [--effort <level>]        continue your most recent course
  tuitor review [--allow-exec]                                          review your due cards offline, with zero tokens (no tutor needed)
  tuitor model [topic] [--allow-exec]                                   skill map: focus or drop concepts, view levels, due cards, misconceptions
  tuitor profile [pref|anchor add|rm ...]                               inspect or edit your learning preferences, background anchors, and stats
  tuitor knowledge                                                      cross-course knowledge overview: mastered, fading, in progress, misconceptions
  tuitor export [topic] [--out <file>]                                  export a course's skill map and Q&A cards to Markdown (offline, zero tokens)
  tuitor forget "<topic>" [--yes]  delete a course and everything under it (dry run without --yes)
  tuitor login             sign in to Codex (ChatGPT) for the tutor (browser approval)
  tuitor logout            remove the stored Codex credential
  tuitor whoami            show whether a Codex credential is present (never the token)
  tuitor doctor            check your terminal + tutor setup, and what to fix if anything's off
  tuitor mcp               run the read-only learner-model MCP server (stdio)
  tuitor ping              check that the daemon is up
  tuitor stop              stop the daemon for this data dir
  tuitor --version         print the version
  tuitor --help            show this message

A course: teach-first at your level on a 0–5 skill map (ask any question or steer anytime),
with spaced re-tests and an optional synthesis capstone. The two hardest questions of each
concept answered without help, plus every question you miss, become cards for \`tuitor review\`.
`;

if (import.meta.main) {
  // A failure the commands do not handle themselves (the daemon does not start, the connection is
  // lost) is one line for the learner, not a stack trace.
  try {
    const [cmd, ...rest] = process.argv.slice(2);
    // The course that `learn`, `model` and `forget` name: every word that is not a flag, so the quotes
    // can be left out.
    const course = rest
      .filter((word) => !word.startsWith("--"))
      .join(" ")
      .trim();
    if (cmd === "--help" || cmd === "-h" || cmd === "help") {
      process.stdout.write(HELP);
    } else if (cmd === "--version" || cmd === "-v" || cmd === "version") {
      // The root package.json is the published package, in a clone and in an install alike.
      const pkg = (await Bun.file(new URL("../../../package.json", import.meta.url)).json()) as {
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
      const { runDoctor } = await import("./doctor");
      if (!(await runDoctor())) process.exitCode = 1;
    } else if (cmd === "mcp") {
      const { runMcp } = await import("./mcp");
      await runMcp();
    } else if (cmd === "learn") {
      const parsed = parseSessionArgs(rest, {
        mastery: true,
        sources: true,
        focus: true,
        allowExec: true,
      });
      const topic = parsed.words.join(" ").trim();
      const hasSources =
        parsed.files.length > 0 || parsed.dir !== undefined || parsed.diff !== undefined;
      if (!topic && !hasSources) {
        process.stderr.write(
          'usage: tuitor learn "<topic>" [--file <path>] [--dir <path>] [--diff [rev]] [--mastery]\n',
        );
        process.exit(2);
      }
      await runLearn(topic, process.env, {
        mastery: parsed.mastery,
        allowExec: parsed.allowExec,
        focus: parsed.focus,
        model: parsed.model,
        effort: parsed.effort,
        files: parsed.files,
        dir: parsed.dir,
        diff: parsed.diff,
        maxKb: parsed.maxKb,
      });
    } else if (cmd === "ask") {
      // `tuitor ask "<question>"`: the quick-answer posture (G1). The question is the remaining args
      // joined, so an unquoted multi-word question (including words like `--force`) still works.
      const parsed = parseSessionArgs(rest);
      const question = parsed.words.join(" ").trim();
      if (!question) {
        process.stderr.write('usage: tuitor ask "<question>"\n');
        process.exit(2);
      }
      await runAsk(question, process.env, { model: parsed.model, effort: parsed.effort });
    } else if (cmd === "resume") {
      const parsed = parseSessionArgs(rest, { allowExec: true });
      await runResume(process.env, {
        model: parsed.model,
        effort: parsed.effort,
        allowExec: parsed.allowExec,
      });
    } else if (cmd === "review") {
      const parsed = parseSessionArgs(rest, { allowExec: true });
      await runReview(process.env, parsed.allowExec);
    } else if (cmd === "model") {
      const parsed = parseSessionArgs(rest, { allowExec: true });
      await runModel(parsed.words.join(" ").trim() || undefined, process.env, {
        model: parsed.model,
        effort: parsed.effort,
        allowExec: parsed.allowExec,
      });
    } else if (cmd === "export") {
      const parsed = parseSessionArgs(rest, { out: true });
      await runExport(parsed.words.join(" ").trim() || undefined, parsed.out);
    } else if (cmd === "profile") {
      await runProfile(rest);
    } else if (cmd === "knowledge") {
      await runKnowledge();
    } else if (cmd === "forget") {
      if (!course) {
        process.stderr.write('usage: tuitor forget "<topic>" [--yes]\n');
        process.exit(2);
      }
      await runForget(course, rest.includes("--yes"));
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

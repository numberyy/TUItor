#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { createCliRenderer } from "@opentui/core";
import {
  type ConceptGraphView,
  type ConceptView,
  type DashOverview,
  type DashTrack,
  runConceptMap,
  runDashboard,
} from "@tuitor/renderer";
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
  // `display` is the learner's literal words shown in the transcript; `agentSeed` is what the agent
  // receives. They differ only when the two must differ (an ingested file: a clean label on screen, the
  // material to the agent) — TUItor never echoes a rewritten teaching instruction as the learner's line.
  seed: { display: string; agentSeed: string } | undefined,
  env: Record<string, string | undefined>,
  deps: LiveDeps = {},
  // An optional honest one-liner shown in the opening frame before the seed echo — today the
  // near-duplicate steering notice ("matches your existing track … resuming it"), so a steered learn
  // never silently lands the learner somewhere they didn't ask for. A transient transcript line
  // (Shell.showNotice), never Canvas state, so a re-attach does not replay it.
  notice?: string,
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
    params: { adapter: "pi" },
    context: { nowMs: (deps.clock ?? Date.now)(), session },
  });
  const live = await startLiveSession(conn, session, deps);
  if (notice !== undefined) live.shell.showNotice(notice, "info");
  if (seed !== undefined) {
    // Echo the learner's literal words into the transcript (not the agent instruction); it is emitted
    // straight over the socket (not through the footer), so without this the very first turn is one-sided.
    live.shell.echoLearnerMessage(seed.display);
    await live.client.call({
      method: "emitEvent",
      params: {
        event: { kind: "learner_message", atMs: (deps.clock ?? Date.now)(), text: seed.agentSeed },
      },
    });
    // The first lesson takes a while to author — show a thinking line until the agent's first mount.
    live.shell.setThinking(true);
  }
  await live.done;
}

export async function runLearn(
  topic: string,
  env: Record<string, string | undefined> = process.env,
  opts: { trust?: boolean; ask?: AskTrust } = {},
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
  // Posture "teach" (G1): the full curriculum — stamped on the opening Digest so the agent plans.
  const opened = await learn(
    caller,
    plan.label,
    { ...deps, sessionId: () => session },
    undefined,
    "teach",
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
  // Seed the agent so a fresh lesson opens on the topic (or the inlined material) — the simpler
  // honest path of design §4: an initial learner_message, immediate-wake. The material rides the
  // conversation, not the frozen prefix, so the cache prefix is untouched. A steered learn (the
  // topic near-matched an existing Track) says so in the opening frame — honest, never silent.
  await runLiveSession(
    conn,
    session,
    { display: plan.display, agentSeed: plan.agentSeed },
    env,
    { mode: screenModeFromEnv(env) },
    opened.steered ? steeringNotice(opened.steered) : undefined,
  );
  disconnect(conn);
}

// The honest opening-frame line for a steered learn: names the existing Track (by its clean display
// title — the stored topic may still be a raw legacy prompt) and states plainly that no new Track was
// created. One place, shared by learn and ask, so the wording cannot drift between the two verbs.
function steeringNotice(steered: { track: string; topic: string }): string {
  return `close match: resuming your existing track "${titleTrack(steered.topic)}" instead of starting a new one`;
}

// `tuitor ask "<question>"`: the QUICK posture (G1). The session opens with posture "answer" stamped on
// the opening Digest, so the agent gives a concise answer (+ at most one inline visual) and offers
// "[t] teach me this properly" — it does NOT spin up a syllabus/curriculum. Reuses the whole learn+live
// machinery (same Track/Session/seed/live spine), differing only in the posture and the seed: no
// PLAN_FIRST solicitation (that asks for a curriculum), and never file-ingestion (a question is not a
// source to teach FROM). Posture is the opening turn's, never a cap — if the learner takes the teach
// offer the agent runs the full curriculum from there.
export async function runAsk(
  question: string,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (!tutorConfiguredOrReport(env)) process.exit(1);
  const deps = liveDeps();
  const session = deps.sessionId();
  const conn = await connectOrSpawn(env);
  const caller = socketCaller(conn, session);
  // The Track opens on the question itself (slugged like any topic), with posture "answer" threaded to
  // the daemon so the OPENING Digest carries it. Same session id the Caller uses (one sitting, one id).
  const opened = await learn(
    caller,
    question,
    { ...deps, sessionId: () => session },
    undefined,
    "answer",
  );
  // A bare question seed — concise-answer posture, NO PLAN_FIRST (that solicits a curriculum). The
  // posture on the Digest is the load-bearing signal; this seed just states the question. A steered
  // ask (the question near-matched an existing Track) says so in the opening frame, same as learn.
  await runLiveSession(
    conn,
    session,
    { display: question, agentSeed: question },
    env,
    { mode: screenModeFromEnv(env) },
    opened.steered ? steeringNotice(opened.steered) : undefined,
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
  // Warm vs cold differ in how the session opens:
  //   warm — the canvas comes back via the late-attach snapshot; seed nothing, the sitting is restored.
  //   cold — emit an OPENING WAKE: a learner_message that wakes the agent so it reads the fresh
  //          struggle/decay snapshot (the frozen-prefix episodic recall, ADR-0018) and revisits recent
  //          work rather than opening cold. Without the wake the agent never runs on resume.
  // The agent's opening turn IS the warm-up (it revisits recentStruggles/decayForecast from its frozen
  // prefix). We do NOT arm a daemon-side recap queue here (the old startRecap): the agent has no recap
  // tool to drive it and nothing called reviewNext, so the armed queue never mounted — yet startRecap's
  // restriction.consumed restricted the cold session for recap items the learner never saw (ADR-0027).
  // Arming a queue that restricts but is never displayed is the dead-end the audit named; the offline-review session
  // (`tuitor review`) is the real recap-quiz surface, driven end-to-end. The seed wording still reflects
  // whether there is recent work to revisit (plan.recapItems, computed daemon-side as the warm-up hint).
  let seed: string | undefined;
  if (plan.mode === "cold") {
    seed =
      plan.recapItems.length > 0
        ? "I'm back — let's warm up by revisiting what I was working on, then pick up where I left off."
        : "I'm back — let's pick up where I left off.";
  }
  await runLiveSession(
    conn,
    plan.session,
    seed === undefined ? undefined : { display: seed, agentSeed: seed },
    env,
    { mode: screenModeFromEnv(env) },
  );
}

// Re-enter a Track FOCUSED on one Concept (the open learner-model screen's enter-action, D-9): same
// warm/cold resume as resumeTrackLive, but seeded with a "Let us focus on: <concept>" learner_message
// so the tutor opens on that Concept (its decay/mastery already live in the frozen snapshot it reads).
// The seed rides the conversation, not the cached prefix, so the cache stays warm. Mirrors
// resumeTrackLive exactly apart from the seed.
async function resumeConceptLive(
  conn: Conn,
  env: Record<string, string | undefined>,
  track: string,
  conceptId: string,
  conceptLabel: string,
): Promise<void> {
  const deps = liveDeps();
  const newSession = deps.sessionId();
  const caller = socketCaller(conn, newSession);
  const plan = await resume(caller, track, { ...deps, sessionId: () => newSession });
  // ADR-0027: seeding the chosen Concept's LABEL into this session loads text-bearing learner memory.
  // If the Concept is untrusted-origin (e.g. minted from an ingested PDF), RESTRICT this session so it
  // runs no unreviewed T3 code — the same memory-out propagation an untrusted Item load triggers.
  // Resolve the Concept's provenance by id (the screen passes the id for exactly this), then restrict
  // before the seed.
  const prov = await caller.send("conceptProvenance", { concept: conceptId }, deps.clock());
  if (
    prov.result.outcome === "ok" &&
    (prov.result.value as { tainted?: boolean } | null)?.tainted === true
  ) {
    await caller.send(
      "restrictSession",
      {
        session: plan.session,
        cause: { origin: "memory_out", detail: `focused concept ${conceptId}` },
      },
      deps.clock(),
    );
  }
  process.stdout.write(`${describeResume(plan)}\n`);
  const focus = `Let us focus on: ${conceptLabel}`;
  await runLiveSession(conn, plan.session, { display: focus, agentSeed: focus }, env, {
    mode: screenModeFromEnv(env),
  });
}

// Bare `tuitor`: the home dashboard (v0.4; ADR-0022). Paint the learner's Subjects → Tracks (mastery
// + due), let them pick one, and re-enter it. With nothing learned yet, print the one-liner to start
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

// The daemon's conceptGraph node shape (prereqs as Concept IDS), passed straight through. Kept local so
// the CLI does not import the daemon — it only re-labels the ids for the screen.
type ConceptNode = Omit<ConceptView, "prereqs"> & { id: string; prereqs: string[] };

// Assemble the renderer's ConceptGraphView from the two daemon reads: resolve each Concept's prereq IDS
// to its LABELS (the screen paints labels, never ids), keeping the daemon's Concept order. An unknown
// prereq id (a Concept not in this Track) degrades to the bare id rather than vanishing.
export function buildConceptGraphView(
  track: string,
  nodes: ConceptNode[],
  misconceptions: { label: string; description: string }[],
): ConceptGraphView {
  const labelOf = new Map(nodes.map((n) => [n.id, n.label]));
  const concepts: ConceptView[] = nodes.map((n) => ({
    id: n.id,
    label: n.label,
    mastery: n.mastery,
    stability: n.stability,
    dropInDays: n.dropInDays,
    prereqs: n.prereqs.map((p) => labelOf.get(p) ?? p),
  }));
  return { track, concepts, misconceptions };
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

// Every Track with at least one mapped Concept, from the same subjectOverview read the home dashboard
// paints — flattened across Subjects + ungrouped, keeping the daemon's newest-first Track order within
// each bucket. Used by the no-arg `tuitor model` empty state: when the newest Track has no Concepts yet
// (live dogfood: a freshly-abandoned prompt-Track), the learner is pointed at the Tracks that DO hold
// their map instead of a dead end. A non-ok read degrades to an empty list — the caller then prints the
// plain empty one-liner, never a crash (the read is display-only, nothing to lose).
async function fetchMappedTracks(conn: Conn): Promise<DashTrack[]> {
  const now = Date.now();
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "mapped-tracks",
    caller: "renderer",
    method: "subjectOverview",
    params: { nowMs: now },
    context: { nowMs: now },
  });
  if (res.result.outcome !== "ok") {
    // Degrade to the plain empty-state, but never SILENTLY (the empty one-liner would otherwise claim
    // "nothing mapped" when the read merely failed — an affirmatively-wrong message). The learner sees
    // why the track list is missing; the screen still opens.
    const why =
      res.result.outcome === "refusal" ? res.result.refusal.reason : res.result.error.message;
    process.stderr.write(`tuitor: could not read the track overview (${why})\n`);
    return [];
  }
  const overview = res.result.value as DashOverview;
  return [...overview.subjects.flatMap((s) => s.tracks), ...overview.ungrouped].filter(
    (t) => t.concepts > 0,
  );
}

// `tuitor model [track]`: the open learner model screen (D-9; v0.4). Paint every Concept in a Track with
// its mastery bar, decay numbers, prereqs, and the Track's misconception tags; the learner arrows to a
// Concept and presses enter to start a session FOCUSED on it (resumeConceptLive seeds the tutor). With no
// track arg it targets the most-recent Track. An empty graph prints a one-liner rather than a blank
// screen — and the NO-ARG case additionally names the Tracks that do have mapped Concepts, so a bare
// `tuitor model` never dead-ends on an accidentally-empty newest Track while older Tracks hold the
// learner's real map. The screen renderer is fully destroyed before the live Session opens its own.
export async function runModel(
  trackArg: string | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const conn = await connectOrSpawn(env);
  try {
    let track = trackArg;
    if (track === undefined) {
      track = await fetchMostRecentTrack(conn);
      if (track === undefined) {
        process.stdout.write('Nothing mapped yet — run  tuitor learn "<topic>"  to start.\n');
        return;
      }
    }
    const now = Date.now();
    const [graphRes, misRes] = await Promise.all([
      call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: "model-graph",
        caller: "renderer",
        method: "conceptGraph",
        params: { track, nowMs: now },
        context: { nowMs: now },
      }),
      call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: "model-mis",
        caller: "renderer",
        method: "listMisconceptions",
        params: { track },
        context: { nowMs: now },
      }),
    ]);
    if (graphRes.result.outcome !== "ok") {
      process.stderr.write(`model unavailable: ${reasonOf(graphRes.result)}\n`);
      return;
    }
    const nodes = (graphRes.result.value as { concepts: ConceptNode[] }).concepts;
    if (nodes.length === 0) {
      // No-arg empty state (live dogfood): the newest Track is often a freshly-abandoned prompt-Track
      // with zero Concepts while OLDER Tracks hold the learner's real map (78 Concepts elsewhere, and
      // the command dead-ended on "Nothing mapped"). When the learner did NOT name a Track, name the
      // Tracks that DO have mapped Concepts so the next move is a copy-paste, not a guess. An EXPLICIT
      // empty track keeps the plain one-liner — the learner asked about that Track specifically.
      if (trackArg === undefined) {
        const mapped = await fetchMappedTracks(conn);
        if (mapped.length > 0) {
          const lines = mapped.map(
            (t) => `  ${t.id}  ${titleTrack(t.topic)} (${t.concepts} concept(s))`,
          );
          process.stdout.write(
            `Nothing mapped in ${track} (your most recent track) yet. Tracks with mapped concepts:\n` +
              `${lines.join("\n")}\n` +
              `Run  tuitor model <track>  to open one.\n`,
          );
          return;
        }
      }
      process.stdout.write(`Nothing mapped in ${track} yet — keep going to build it up.\n`);
      return;
    }
    const misconceptions =
      misRes.result.outcome === "ok"
        ? (misRes.result.value as { misconceptions: { label: string; description: string }[] })
            .misconceptions
        : [];
    const view = buildConceptGraphView(track, nodes, misconceptions);
    // The screen renderer is fully destroyed (even if the picker throws) before the live Session opens
    // its own — one renderer owns the terminal at a time.
    const renderer = await createCliRenderer({ exitOnCtrlC: false });
    let concept: string | undefined;
    try {
      concept = await runConceptMap(renderer, view);
    } finally {
      renderer.destroy();
    }
    if (concept !== undefined) {
      // `concept` is the Concept id; map it to its label for the seed (the view already has both).
      const label = view.concepts.find((c) => c.id === concept)?.label ?? concept;
      await resumeConceptLive(conn, env, track, concept, label);
    }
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

// `tuitor review`: the offline-review session (P1-2; doc 6 §8). Drive the FSRS-due queue end-to-end
// over the live renderer with NO agent and NO model — the README's "review runs offline with zero
// tokens" promise made real. The Conductor (in tuitord) owns the queue/interleaving/grading/exit-ticket;
// this opens a session, arms the queue (startReview), and hands off to the offline-review driver
// (review.ts), which reuses the Shell + the prefab registry the lesson loop already uses. No tutor
// pre-flight: review never needs a provider (that is the whole point). A review session's `sessions` row
// needs a valid Track FK; the Conductor's queue is cross-Track regardless, so we bind the row to the
// learner's most-recent Track. Nothing learned yet → nothing to review, surfaced as a one-liner; an
// empty due queue is caught by a cheap sessionless dueReviews pre-flight and surfaced the same way,
// without ever booting (and visibly flashing) the alternate-screen renderer.
// The one nothing-due line, shared by the pre-flight and the armed-queue fallback below so the two
// paths can never drift into different wordings (the old fallback printed the ticket's source verbatim,
// which for an empty queue is literally "empty" — the doubled "…is empty (empty)." wart).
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
    // Pre-flight the due queue BEFORE any renderer exists (live dogfood: an empty queue used to boot
    // the full alternate screen, tear it down, and only then print the nothing-due line — a jarring
    // flash for a no-op). dueReviews reads the same cross-Track population startReview arms, and this
    // call is sessionless (no session in context), so the route's memory-out restriction seam
    // propagates nothing and the check writes no state. A non-ok pre-flight is NOT swallowed into a
    // fake "nothing due" — it falls through to the real session, where the Conductor (the authority)
    // surfaces the failure loudly; only a confirmed-empty queue short-circuits.
    const now = Date.now();
    const due = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "review-preflight",
      caller: "renderer",
      method: "dueReviews",
      params: { nowMs: now },
      context: { nowMs: now },
    });
    if (due.result.outcome === "ok" && (due.result.value as unknown[]).length === 0) {
      process.stdout.write(`${NOTHING_DUE}\n`);
      return;
    }
    const review = await startReviewSession(conn, track, {
      mode: screenModeFromEnv(env),
      ...deps,
    });
    if (review.queued === 0) {
      // The pre-flight saw due Items but the Conductor armed none (graded elsewhere in the gap, or the
      // pre-flight read was non-ok and we fell through): tear the empty session down at once (the
      // driver's first reviewNext is `done`, which finishes + resolves the ticket) and print the same
      // nothing-due line.
      await review.done;
      process.stdout.write(`${NOTHING_DUE}\n`);
      return;
    }
    process.stdout.write(`Reviewing ${review.queued} due item(s) — zero tokens, all offline.\n`);
    const ticket = await review.done;
    process.stdout.write(
      `Review done: ${ticket.items.length} card(s) revisited (${ticket.source}).\n`,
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
  tuitor                   home: your Subjects → Tracks (mastery + due); pick one to continue
  tuitor ask "<question>"  a quick answer (one concise move + an offer to teach it properly), no syllabus
  tuitor learn "<topic>"   create or reopen a Track and begin a lesson
  tuitor learn <file> [--trust]  teach from a local file; restricted by default, --trust to vouch for it
  tuitor trust --list      list the outside sources you've chosen to always trust
  tuitor trust --forget <path>  forget an always-trusted source
  tuitor resume            jump straight back into your last Track (warm within ~4h, else a cold recap)
  tuitor review            review your due cards offline, with zero tokens (no tutor needed)
  tuitor model [track]     open your learner model: every Concept's mastery, decay, prereqs; pick one to focus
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
    const topic = rest.find((a) => !a.startsWith("--"));
    if (!topic) {
      process.stderr.write('usage: tuitor learn "<topic>" [--trust]\n');
      process.exit(2);
    }
    await runLearn(topic, process.env, { trust });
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

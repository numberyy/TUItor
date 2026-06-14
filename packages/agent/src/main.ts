import { readFileSync } from "node:fs";
import { type DispatchResponse, type Item, Item as ItemSchema } from "@tuitor/schemas";
import { z } from "zod";
import {
  connectAgent,
  disconnectAgent,
  emitMove,
  emitText,
  emitToolActivity,
  emitTrace,
  nextDigest,
  runWakeLoop,
} from "./client";
import { type ProviderModelConfig, readProviderConfig } from "./config";
import { ContextBudgetError, type ConversationEntry, compact, renderDigest } from "./context";
import { assertContextFits, buildFrozenContext, createPiSession, type PiSessionDeps } from "./pi";
import type { AgentPort } from "./port";
import { type Script, ScriptedAgent } from "./scripted";

// The tuitor-agent process entrypoint (ADR-0017): tuitord spawns and supervises this child; it
// is an ordinary Dispatch client with no special privileges. It connects to the daemon's
// socket, handshakes, subscribes to its session's Digests, and drives whichever AgentPort
// adapter is configured. v0.1 ships two adapters: the deterministic scripted adapter (this
// file's `scripted` mode, the token-free integration driver) and the pi adapter (`pi` mode).
//
// Config arrives by environment, since tuitord spawns the process: TUITOR_AGENT_SOCKET (the
// daemon socket), TUITOR_AGENT_SESSION (the session to drive), TUITOR_AGENT_ADAPTER
// ("scripted"|"pi"), TUITOR_AGENT_SCRIPT (the script fixture path for scripted), and
// TUITOR_DATA_DIR (the pi session-file dir + provider/model env for pi). The scripted clock is a
// monotonic injected step (deterministic, no model latency to time); the pi loop is woken by
// Digests and parks between them.

const AgentConfig = z.object({
  socket: z.string(),
  session: z.string(),
  adapter: z.enum(["scripted", "pi"]),
  scriptPath: z.string().optional(),
  dataDir: z.string().optional(),
});
type AgentConfig = z.infer<typeof AgentConfig>;

export function readConfig(env: Record<string, string | undefined>): AgentConfig {
  return AgentConfig.parse({
    socket: env.TUITOR_AGENT_SOCKET,
    session: env.TUITOR_AGENT_SESSION,
    adapter: env.TUITOR_AGENT_ADAPTER ?? "scripted",
    scriptPath: env.TUITOR_AGENT_SCRIPT,
    dataDir: env.TUITOR_DATA_DIR,
  });
}

// The script fixture validates as data on load — a malformed step fails here, loudly, before
// the agent ever connects, rather than mid-session. The shape mirrors Script in scripted.ts;
// moves carry an arbitrary params object (the Dispatch route validates the inner shape).
const ScriptSchema = z.array(
  z.object({
    match: z.object({
      reason: z.enum(["learner_message", "mechanical_burst", "idle"]).optional(),
      session: z.string().optional(),
      summaryIncludes: z.array(z.string()).optional(),
    }),
    moves: z.array(
      z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("dispatch"),
          call: z.object({ method: z.string(), params: z.record(z.string(), z.unknown()) }),
        }),
        z.object({ kind: z.literal("branch"), label: z.string().optional() }),
        z.object({ kind: z.literal("rewind"), to: z.string() }),
      ]),
    ),
  }),
) satisfies z.ZodType<Script>;

export function loadScript(path: string): Script {
  return ScriptSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

function buildPort(config: AgentConfig): AgentPort {
  if (!config.scriptPath) {
    throw new Error("scripted adapter requires TUITOR_AGENT_SCRIPT");
  }
  return new ScriptedAgent(loadScript(config.scriptPath));
}

// Run the agent against a live daemon until the wake loop is stopped (the process exits when
// tuitord kills it, or when its stop flag is set). The scripted adapter uses a monotonic injected
// step so its session is deterministic and replays byte-stably; the pi adapter runs the model
// loop. The adapter is chosen by config — both are ordinary Dispatch clients (ADR-0017).
export async function runAgent(env: Record<string, string | undefined>): Promise<void> {
  const config = readConfig(env);
  if (config.adapter === "pi") return runPiAgent(env, config);
  const port = buildPort(config);
  const conn = await connectAgent(config.socket, config.session);
  let t = 0;
  const clock = () => (t += 1);
  const stop = { stopped: false };
  const shutdown = () => {
    stop.stopped = true;
    disconnectAgent(conn);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await runWakeLoop(conn, port, clock, stop);
}

// How fetchProfileSnapshot reaches Dispatch: a read seam (method + params -> response). The live
// agent connection satisfies it via emitMove; a stub satisfies it in tests, so the snapshot shape is
// unit-testable with no socket. Mirrors the CLI's Caller seam.
export type SnapshotReader = (
  method: string,
  params: Record<string, unknown>,
  nowMs: number,
) => Promise<DispatchResponse>;

// The decay opener's near-term window + cap: a Concept leads the opener only if its most fragile card
// is predicted to drop within DECAY_WINDOW_DAYS, and at most DECAY_MAX of them, so the block stays
// bounded and honest (a fortnight-out card is not "decaying soon").
const DECAY_WINDOW_DAYS = 7;
const DECAY_MAX = 5;

// Fetch the learner-profile snapshot the frozen context is built from, ONCE at session start
// (ADR-0011: the snapshot is frozen for the session — mastery changes arrive as Digest deltas, they
// never edit the cached prefix). Small by construction: the due-review count plus per-Concept
// mastery for the Concepts the due Items touch. Reads only — dueReviews, then mastery per distinct
// Concept — so it spends no tokens and the model reconstructs the live picture as snapshot + deltas.
// A read that refuses or returns nothing degrades to a plain line rather than failing session start.
// Deterministic: Concepts are visited in dueReviews order (de-duped, order-preserving), so the same
// daemon state yields a byte-identical snapshot string (the cached prefix depends on it, ADR-0011).
export async function fetchProfileSnapshot(read: SnapshotReader, nowMs: number): Promise<string> {
  const dueRes = await read("dueReviews", {}, nowMs);
  if (dueRes.result.outcome !== "ok") return "no review history yet";
  const due: Item[] = z.array(ItemSchema).parse(dueRes.result.value ?? []);
  const concepts = [...new Set(due.flatMap((i) => i.conceptLinks))];
  const lines: string[] = [`${due.length} review(s) due`];
  for (const concept of concepts) {
    const mRes = await read("mastery", { concept }, nowMs);
    if (mRes.result.outcome !== "ok") continue;
    const m = mRes.result.value as { mastery?: number; coverage?: number };
    const mastery = m.mastery === undefined ? "unexplored" : m.mastery.toFixed(2);
    lines.push(`${concept}: mastery ${mastery}`);
  }
  // The Subjects the learner is already studying (v0.4; ADR-0022) — so on a fresh Track the tutor can
  // place it under an existing Subject (providing its label reuses it) rather than spawning a stray one.
  // The cross-Track concept detail does NOT live here (it would bloat and stale the frozen prefix); it
  // rides the placeTrack result, append-only, after the Track is placed.
  const subjRes = await read("subjects", {}, nowMs);
  if (subjRes.result.outcome === "ok") {
    const subjects = (subjRes.result.value as { subjects: { id: string; label: string }[] })
      .subjects;
    if (subjects.length > 0) {
      lines.push(
        "Subjects you're studying (place a new Track under one with placeTrack, or name a new one):",
      );
      for (const s of subjects) lines.push(`- ${s.label} (${s.id})`);
    }
  }
  // The Items the learner recently struggled on in this Track (v0.4b; ADR-0018) — graded "again" or
  // "hard", most recent first. The tutor opens by REVISITING one of these (a quick re-check) instead of
  // re-teaching from zero. The agent client injects the session, so params stay empty. Read at session
  // start and ordered by the daemon (recorded_ms DESC), so the block is byte-stable in the frozen prefix
  // (ADR-0011). A refused read or no struggles omits the block — a degrade, never a failed session start.
  const strugRes = await read("recentStruggles", {}, nowMs);
  if (strugRes.result.outcome === "ok") {
    const struggles = (strugRes.result.value as { struggles: { prompt: string; grade: string }[] })
      .struggles;
    if (struggles.length > 0) {
      lines.push("Recently struggled (revisit these, don't re-teach from zero):");
      for (const s of struggles) lines.push(`- ${s.prompt} (graded ${s.grade})`);
    }
  }
  // Decay-aware openers (v0.4 exit #3): the Concepts in this Track whose recall is predicted to fade,
  // soonest first — so the tutor opens by resurfacing what is actually decaying and CITES the real
  // number (retention now, days until it drops below threshold), not vibes. The daemon sorts by
  // soonest drop then concept id ASC and pins every prediction to the wake `nowMs`, and the numbers are
  // formatted at fixed precision here, so the block is byte-stable in the frozen prefix (ADR-0011).
  // Concept ids + numbers only — no taint. WINDOW + CAP: only Concepts whose most fragile card drops
  // within the next week (or is already below) lead the opener, and at most DECAY_MAX of them — so a
  // well-mastered, recently-reviewed Concept (whose card still drops ~stability days out) is NOT framed
  // as "decaying", and the block stays bounded in the frozen prefix like recentStruggles' LIMIT. An
  // empty (or all-far-future) forecast omits the block (a degrade, never a crash).
  const decayRes = await read("decayForecast", {}, nowMs);
  if (decayRes.result.outcome === "ok") {
    const forecast = (
      decayRes.result.value as {
        forecast: { concept: string; retention: number; dropInDays: number }[];
      }
    ).forecast;
    const decaying = forecast.filter((f) => f.dropInDays <= DECAY_WINDOW_DAYS).slice(0, DECAY_MAX);
    if (decaying.length > 0) {
      lines.push("Decaying soon (revisit before they slip; cite the number):");
      for (const f of decaying) {
        lines.push(
          `- ${f.concept}: retention ${Math.round(f.retention * 100)}%, drops below threshold in ${f.dropInDays.toFixed(1)}d`,
        );
      }
    }
  }
  return lines.join("\n");
}

// The pi-backed wake loop. Each tutoring tool emits its Dispatch move through the live connection
// (emitMove), so the model's tool calls reach the daemon as the `agent` caller exactly as the
// scripted adapter's moves do. On each pushed Digest the loop appends it to the assembler's
// append-only conversation, asserts the context still fits the budget (loud failure before the
// model is prompted — pi swallows in-hook errors, see assertContextFits), and prompts the model
// with the rendered Digest. Respawn warm-resumes by construction (ADR-0017): the pi session file
// under the data dir plus Registrar state carry the session across a crash; a fresh child rebuilds
// the same assembler inputs and continues. The profile snapshot is fetched ONCE at session start
// (ADR-0011: frozen for the session — mastery changes arrive as Digest deltas, never edit the cached
// prefix), and each turn's measured token/cost usage is reported to the daemon's cost meter (v0.2).
export async function runPiAgent(
  env: Record<string, string | undefined>,
  config: AgentConfig,
): Promise<void> {
  if (!config.dataDir) throw new Error("pi adapter requires TUITOR_DATA_DIR");
  const provider: ProviderModelConfig = readProviderConfig(env);
  const conn = await connectAgent(config.socket, config.session);

  // The assembler's append-only conversation; the wake loop appends Digests, the context hook
  // renders the whole array on every LLM call (ADR-0011, append-only).
  const conversation: ConversationEntry[] = [];
  // The injected clock advances once per wake, not per move — every Dispatch move a wake emits
  // shares that wake's timestamp, matching the scripted adapter's per-wake cadence (it calls
  // clock() once per turn). Stamping per-move would make replay timing meaningless; per-wake
  // keeps the two adapters' journaled cadence honest and aligned.
  let wake = 0;
  const monotonic = () => wake;
  // The real profile snapshot, fetched once at session start (replaces the v0.1 stub). Frozen into
  // the prefix for the whole session (ADR-0011). The fetch reads at wake 0 (before any turn).
  const profileSnapshot = await fetchProfileSnapshot(
    (method, params, nowMs) => emitMove(conn, { method, params }, nowMs),
    monotonic(),
  );
  // Per-wake mount tracking for propose-failure recovery (audit P0-6; pre-v1 audit §5 P0-6). The wake
  // resets `mounted` to false; the shared emit wrapper flips it true the instant a `mount` move returns ok.
  // A wake that ends with `mounted` still false (a malformed/refused propose that the model never repaired,
  // and no prose markdown either) would otherwise leave a blank screen — so the loop re-prompts ONCE with a
  // recovery nudge so the model fixes its call and ends the turn with something on screen, never a silent
  // wedge. The flag is the single mount chokepoint (every tutoring move flows through this one emit).
  const wakeMount = { mounted: false };
  const deps: PiSessionDeps = {
    config: provider,
    dataDir: config.dataDir,
    emit: async (move) => {
      const response = await emitMove(conn, move.call, monotonic());
      if (move.call.method === "mount" && response.result.outcome === "ok") {
        wakeMount.mounted = true;
      }
      return response;
    },
    frozen: buildFrozenContext(profileSnapshot),
    conversation,
    // Each assistant turn's measured usage rides the daemon's cost meter. Fire-and-forget: the meter
    // is observability, never pedagogy — a dropped report only lags the status bar, it gates nothing.
    onUsage: (usage) => {
      // Swallow a rejected fire-and-forget (a dropped socket): the report only lags the status bar; an
      // unhandled rejection would otherwise take down the whole agent process.
      void emitMove(conn, { method: "reportUsage", params: usage }, monotonic()).catch(() => {});
    },
    // The model's live reasoning, throttled by the pi adapter, forwarded to the daemon's agentTrace
    // route (THINKING-TRACES). Fire-and-forget like the cost meter: a trace is transient renderer chrome,
    // NEVER journaled, never a tutoring move, never in the frozen context — a dropped one only skips a
    // frame of dim reasoning. The throttle owns the cadence (a few updates/sec); the timestamp is inert
    // (a trace is not journaled). Reasoning is rendered, never stored or egressed (local-first).
    emitTrace: (text) => {
      // Swallow a rejected fire-and-forget (a dropped socket): a missed trace only skips a frame of dim
      // reasoning; an unhandled rejection would otherwise crash the agent process.
      void emitTrace(conn, text, monotonic()).catch(() => {});
    },
    // The model's streaming FINAL prose tail (progress-UX §6), forwarded to the daemon's agentText route.
    // Same fire-and-forget posture as emitTrace: transient renderer chrome, NEVER journaled — the post-turn
    // markdown mount is the durable record and replaces this tail. A dropped one only skips a frame.
    emitText: (text) => {
      void emitText(conn, text, monotonic()).catch(() => {});
    },
    // One tool-activity row per tool call (progress-UX §6), forwarded to the daemon's agentTool route. A
    // transient MIRROR of the journaled tool call — fire-and-forget like the trace; a dropped row only skips
    // a dim frame of the progress tree.
    emitToolActivity: (op) => {
      void emitToolActivity(conn, op, monotonic()).catch(() => {});
    },
  };
  const { session, disposeTrace } = await createPiSession(deps);

  const stop = { stopped: false };
  const shutdown = () => {
    stop.stopped = true;
    // Cancel any pending trace flush BEFORE the process exits so the throttle's timer never leaks
    // (THINKING-TRACES). A no-op when no trace sink was wired.
    disposeTrace?.();
    session.dispose();
    disconnectAgent(conn);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  while (!stop.stopped) {
    const digest = await nextDigest(conn);
    if (stop.stopped) return;
    wake += 1;
    wakeMount.mounted = false;
    conversation.push({ kind: "digest", digest });
    ensureContextFits(deps, conversation);
    await session.prompt(renderDigest(digest));
    // Propose-failure recovery (audit P0-6): if the wake mounted nothing (a malformed/refused propose the
    // model never repaired, and no prose to mount below either), the turn would end on a blank screen. The
    // tool failure already reached the model as a tool result inside session.prompt(); here we re-prompt
    // ONCE with an explicit recovery nudge so it fixes the call and mounts. The failure detail is already in
    // pi's in-turn transcript (the inTurnToolTail the context hook carries), so the nudge stays short. One
    // retry only: if it still mounts nothing, the wake ends (the next learner action wakes it again) rather
    // than looping the model forever — never a wedge, never an unbounded retry.
    const tutorText = session.getLastAssistantText();
    if (!wakeMount.mounted && !(tutorText && tutorText.length > 0)) {
      await session.prompt(RECOVERY_NUDGE);
    }
    const finalText = session.getLastAssistantText();
    accumulateTutorTurn(conversation, finalText);
    // Show the tutor's prose to the learner. The agent teaches by mounting widgets, but it also
    // talks (greetings, transitions, the explanation around a widget) — and that text has no other
    // path to the renderer (only mounts ride the canvas channel). So a turn that produced prose
    // mounts it as a markdown card in the transcript; a tool-only turn (pi returns undefined) mounts
    // nothing. Reuses the markdown prefab + the canvas-push channel; flow keeps it in the scrolling
    // conversation alongside whatever widget the same turn also mounted.
    if (finalText && finalText.length > 0) {
      await emitMove(
        conn,
        {
          method: "mount",
          params: {
            handle: `tutor:${wake}`,
            artifact: { kind: "prefab", name: "markdown", props: { text: finalText } },
            placement: "flow",
          },
        },
        monotonic(),
      );
    }
  }
}

// The one-line recovery re-prompt (audit P0-6). Fed back to the model when a wake mounted nothing and
// produced no prose — the model's failed tool call (a Zod validation error or a Registrar Refusal) is
// already in its in-turn transcript, so this only has to tell it to repair and finish with something on
// screen. Kept terse: it is a transient turn message, never the frozen prefix.
const RECOVERY_NUDGE =
  "Your last move did not put anything on the learner's screen (a tool call failed or was refused). " +
  "Read the error in your previous tool result, fix the call, and end this turn with one mounted activity " +
  "(a worked-example, quiz, or flashcard) — never leave the screen blank.";

// The loud budget guard with the compact() fold (ADR-0011; pi swallows in-hook throws, see
// assertContextFits). assertContextFits throws ContextBudgetError naming compact(); on the first
// such throw we fold the conversation (rewind-and-summarize) and retry the check ONCE. If the
// folded context STILL overflows, the loud failure stands — the fold could not help, and ADR-0011
// forbids silently truncating. The fold is spliced into the SAME conversation array the pi context
// hook closes over (a reassign would leave the hook pointing at the pre-fold array), so the next
// assemble() — both the guard's and pi's hook — sees the folded layout, prefix still byte-identical.
export function ensureContextFits(deps: PiSessionDeps, conversation: ConversationEntry[]): void {
  try {
    assertContextFits(deps);
  } catch (e) {
    if (!(e instanceof ContextBudgetError)) throw e;
    conversation.splice(0, conversation.length, ...compact(conversation));
    assertContextFits(deps);
  }
}

// Append the tutor's assistant turn to the append-only conversation so the fold and the next
// turn's context carry the real back-and-forth (without this the conversation held only Digests,
// never what the tutor said). An empty turn, or a tool-only turn with no prose (pi returns
// undefined), appends nothing.
export function accumulateTutorTurn(
  conversation: ConversationEntry[],
  tutorText: string | undefined,
): void {
  if (tutorText && tutorText.length > 0) conversation.push({ kind: "tutor", text: tutorText });
}

if (import.meta.main) {
  await runAgent(process.env);
}

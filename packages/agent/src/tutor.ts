import type { AssistantMessage, Message, Tool } from "@earendil-works/pi-ai";
import { type Digest, type DispatchResponse, KnowledgeOverview, TrackState } from "@tuitor/schemas";
import type { FetchWebOptions } from "@tuitor/tools";
import { type ModelCall, type ModelStreamEvent, SignInRejected, usageOf } from "./model";
import type { AgentPort, EmitTurnMove } from "./port";
import {
  type SessionProfilePrefix,
  stateBlock,
  TUTOR_SYSTEM_PROMPT,
  TUTOR_TOOL,
  TUTOR_TOOL_NAME,
} from "./turn-prompt";
import {
  buildWorldToolContext,
  clearOldToolResults,
  executeWorldToolCall,
  MAX_READ_STEPS,
  statusLabelForWorldTool,
  WORLD_TOOL_NAMES,
} from "./world-tools";

// The model adapter of the Socratic loop (spec 12 §6). It keeps no state between wakes: on every wake
// (and once at start) it reads the Track's state from the daemon, and if the tutor owes a turn it asks
// the model for exactly one `tutor_turn` call and sends it to the daemon. The daemon checks the turn
// against the teaching rules; a refused or unusable reply is tried once more with the reason, then the
// learner is told, and their next message wakes the tutor again. A rejected sign-in is not tried again:
// the learner is told to run `tuitor login`, and the next request reads the new login.
//
// An `ask` sitting (posture "answer") is the exception: a plain question-and-answer chat. Its history
// lives in this process only, and the daemon records nothing of it.

const ASK_SYSTEM_PROMPT = `You answer questions inside a terminal app. Answer concisely and correctly in plain text, no LaTeX, no Markdown tables. If the question is big enough to need a course, answer it briefly and say the learner can quit (q) and run the learn command the app shows on exit.`;

const SIDE_SYSTEM_PROMPT = `You are a Socratic tutor answering a quick side clarifying question while the learner is still working on an open question (for example inside a code editor). Answer their clarifying question directly and concisely (small syntax examples in fenced code blocks are fine), WITHOUT giving away the complete answer or full working solution to the open question. Keep it brief and plain text, no LaTeX.`;

// Hard per-turn ceilings across initial attempt + refusal retry (ADR-0042):
// - Normal turns: 1 model call (2 max on refusal).
// - World-tool turns: at most 2 read steps + 1 tutor_turn + 1 refusal repair (4 calls total, NEVER 6).
// - Hard wall-clock deadline across the entire turn so slow retries never hang indefinitely.
export const MAX_TURN_MODEL_CALLS = 4;
export const MAX_TURN_WALL_MS = 60_000;

export type TutorDeps = {
  model: ModelCall;
  // Wall time for each move: one wake spans seconds of model calls, and the journal measures how long
  // the learner waited from these stamps.
  now: () => number;
  // Optional overrides for PR 3 world tools (used by deterministic security/agent tests).
  cwd?: string;
  fetchWebOptions?: FetchWebOptions;
  toolTimeoutMs?: number;
  turnTimeoutMs?: number;
};

type Failure = { ok: false; problem: string; fix?: string; priorToolMessages?: Message[] };
type Attempt = { ok: true } | Failure;
type TurnBudget = { callsUsed: number; deadlineMs: number };

function loginStep(failure: Failure): string {
  return failure.fix ? `${failure.fix} ` : "";
}

export class TutorAgent implements AgentPort {
  private readonly askHistory: Message[] = [];
  // Frozen session-start learner profile snapshot so mid-session pref/anchor updates don't bust
  // the prompt-cache prefix across consecutive turns.
  private profilePrefix?: SessionProfilePrefix;
  private streamSeq = 0;

  constructor(private readonly deps: TutorDeps) {}

  async start(emit: EmitTurnMove): Promise<void> {
    await this.teachIfOwed(emit);
  }

  // A wake is always a learner action: their message in an `ask` sitting, their reply in a lesson,
  // or a non-destructive side clarification (`mode: "side"`).
  async turn(digest: Digest, emit: EmitTurnMove): Promise<void> {
    const state = await this.readState(emit);
    if (digest.mode === "side") await this.answerSide(digest, state, emit);
    else if (state.posture === "answer") await this.answer(digest, emit);
    else await this.teachIfOwed(emit, state);
  }

  private async readState(emit: EmitTurnMove): Promise<TrackState> {
    const res = await this.call(emit, "trackState", {});
    if (res.result.outcome !== "ok") throw new Error(`trackState: ${JSON.stringify(res.result)}`);
    const state = TrackState.parse(res.result.value);
    if (this.profilePrefix === undefined) {
      this.profilePrefix = {
        preferences: state.preferences ?? [],
        anchors: state.anchors ?? [],
      };
    } else {
      const livePrefIds = new Set((state.preferences ?? []).map((p) => p.id));
      const liveAnchorIds = new Set((state.anchors ?? []).map((a) => a.id));
      if (
        this.profilePrefix.preferences.some((p) => !livePrefIds.has(p.id)) ||
        this.profilePrefix.anchors.some((a) => !liveAnchorIds.has(a.id))
      ) {
        this.profilePrefix = {
          preferences: this.profilePrefix.preferences.filter((p) => livePrefIds.has(p.id)),
          anchors: this.profilePrefix.anchors.filter((a) => liveAnchorIds.has(a.id)),
        };
      }
    }
    return state;
  }

  private async teachIfOwed(emit: EmitTurnMove, known?: TrackState): Promise<void> {
    let state = known ?? (await this.readState(emit));
    if (state.posture !== "teach" || !state.owed) return;
    const budget: TurnBudget = {
      callsUsed: 0,
      deadlineMs: this.deps.now() + (this.deps.turnTimeoutMs ?? MAX_TURN_WALL_MS),
    };
    let attempt = await this.attempt(emit, state, budget);
    if (!attempt.ok && attempt.fix === undefined) {
      // The record can change during the model call: a Review answer, or a second screen on this Track.
      state = await this.readState(emit);
      if (!state.owed) return;
      if (budget.callsUsed < MAX_TURN_MODEL_CALLS && this.deps.now() < budget.deadlineMs) {
        // Refusal repair uses strictly 1 model call (world tools disabled; already-fetched tool
        // results from attempt 1 are carried forward) so one learner turn NEVER exceeds 4 calls.
        attempt = await this.attempt(
          emit,
          state,
          budget,
          attempt.problem,
          attempt.priorToolMessages,
        );
      }
    }
    if (attempt.ok) return;
    await this.call(emit, "agentText", {
      text: `The tutor could not make its next question (${attempt.problem}). ${loginStep(attempt)}Send any message to try again.`,
    });
  }

  private async attempt(
    emit: EmitTurnMove,
    state: TrackState,
    budget: TurnBudget,
    problem?: string,
    priorToolMessages?: Message[],
  ): Promise<Attempt> {
    const block = stateBlock(state, this.profilePrefix);
    const content = problem
      ? `${block}\n\nYour last reply was not used: ${problem}\nCall ${TUTOR_TOOL_NAME} exactly once, fixed.`
      : block;
    const isRetry = problem !== undefined;
    const worldCtx = isRetry
      ? {
          tools: [],
          fileScope: { files: [], dirs: [], cwd: this.deps.cwd ?? process.cwd() },
          urlScope: { allowed: new Set<string>() },
          canRecall: false,
          allowedFilesSummary: [],
          allowedUrlsSummary: [],
        }
      : buildWorldToolContext(state, this.deps.cwd);
    const messages: Message[] = [
      { role: "user", content, timestamp: this.deps.now() },
      ...(priorToolMessages ?? []),
    ];
    const fetchedToolMessages: Message[] = [];
    const worldDeps = {
      fetchWebOptions: this.deps.fetchWebOptions,
      timeoutMs: this.deps.toolTimeoutMs,
      readKnowledgeOverview: async (): Promise<KnowledgeOverview | undefined> => {
        const res = await this.call(emit, "knowledgeOverview", {});
        if (res.result.outcome !== "ok") return undefined;
        return KnowledgeOverview.parse(res.result.value);
      },
    };

    // Normal turns with no world tools stay strictly 1 model call (ADR-0031).
    // Refusal retries strip world tools (strictly 1 repair call).
    // When world tools apply, allow at most MAX_READ_STEPS (2) parallel read-only tool steps before
    // stripping read tools so step 3 MUST call `tutor_turn` (and hard-capped by TurnBudget).
    const maxSteps = !isRetry && worldCtx.tools.length > 0 ? MAX_READ_STEPS : 0;

    for (let step = 0; step <= maxSteps; step++) {
      if (budget.callsUsed >= MAX_TURN_MODEL_CALLS) {
        return {
          ok: false,
          problem: `exceeded turn budget of ${MAX_TURN_MODEL_CALLS} model calls`,
        };
      }
      if (step > 0 && this.deps.now() >= budget.deadlineMs) {
        return { ok: false, problem: "turn time limit reached before finishing" };
      }
      const canUseWorldTools =
        !isRetry &&
        worldCtx.tools.length > 0 &&
        step < maxSteps &&
        budget.callsUsed + 1 < MAX_TURN_MODEL_CALLS &&
        this.deps.now() < budget.deadlineMs;
      const tools: Tool[] = canUseWorldTools
        ? [TUTOR_TOOL as Tool, ...worldCtx.tools]
        : [TUTOR_TOOL as Tool];
      const streamId = `s${++this.streamSeq}`;
      const streamer = this.createStreamer(emit, streamId, "explain");
      const pruned = clearOldToolResults(messages);
      budget.callsUsed += 1;
      const reply = await this.ask(
        emit,
        {
          systemPrompt: TUTOR_SYSTEM_PROMPT,
          messages: pruned,
          tools,
        },
        streamer.onEvent,
      );
      await streamer.drain();
      if (!reply.ok) {
        await streamer.resetIfSent();
        return { ...reply, priorToolMessages: fetchedToolMessages };
      }

      const calls = reply.message.content.filter((c) => c.type === "toolCall");
      const tutorCalls = calls.filter((c) => c.name === TUTOR_TOOL_NAME);
      const readCalls = calls.filter((c) => WORLD_TOOL_NAMES.has(c.name));

      // Execute parallel read-only world tool calls if permitted on this step and no tutor_turn yet.
      if (canUseWorldTools && tutorCalls.length === 0 && readCalls.length > 0) {
        await streamer.resetIfSent();
        messages.push(reply.message);
        fetchedToolMessages.push(reply.message);
        const firstRead = readCalls[0];
        if (firstRead) {
          await this.call(emit, "agentStatus", {
            label: statusLabelForWorldTool(firstRead.name, firstRead.arguments ?? {}),
          }).catch(() => {});
        }
        const remainingMs = Math.max(1_000, budget.deadlineMs - this.deps.now());
        const effectiveDeps = {
          ...worldDeps,
          timeoutMs: Math.min(worldDeps.timeoutMs ?? 25_000, remainingMs),
        };
        const results = await Promise.all(
          readCalls.map(async (rc) => {
            const out = await executeWorldToolCall(rc, worldCtx, effectiveDeps);
            return {
              role: "toolResult" as const,
              toolCallId: rc.id,
              toolName: rc.name,
              content: [{ type: "text" as const, text: out.text }],
              isError: out.isError,
              timestamp: this.deps.now(),
            };
          }),
        );
        messages.push(...results);
        fetchedToolMessages.push(...results);
        continue;
      }

      const call = tutorCalls[0];
      if (calls.length !== 1 || call === undefined || call.name !== TUTOR_TOOL_NAME) {
        await streamer.resetIfSent();
        return {
          ok: false,
          problem: `expected one ${TUTOR_TOOL_NAME} call, got ${calls.length === 0 ? "none" : calls.map((c) => c.name).join(", ")}`,
          priorToolMessages: fetchedToolMessages,
        };
      }
      if (call.argumentsError) {
        await streamer.resetIfSent();
        return { ok: false, problem: call.argumentsError, priorToolMessages: fetchedToolMessages };
      }
      const ackNotes = state.pendingNotes?.length ?? 0;
      const res = await this.call(emit, "tutorTurn", {
        ...call.arguments,
        turn: state.turns + 1,
        ...(ackNotes > 0 ? { ackNotes } : {}),
      });
      if (res.result.outcome === "ok") return { ok: true };
      await streamer.resetIfSent();
      return {
        ok: false,
        problem:
          res.result.outcome === "refusal" ? res.result.refusal.reason : res.result.error.message,
        priorToolMessages: fetchedToolMessages,
      };
    }

    return {
      ok: false,
      problem: `exceeded max read steps without calling ${TUTOR_TOOL_NAME}`,
      priorToolMessages: fetchedToolMessages,
    };
  }

  private async answerSide(digest: Digest, state: TrackState, emit: EmitTurnMove): Promise<void> {
    const open = state.exchanges.at(-1);
    const contextLines = [`Course: ${state.topic}`];
    if (state.preferences && state.preferences.length > 0) {
      contextLines.push(
        `Learner preferences:\n${state.preferences.map((p) => `- ${p.rule}`).join("\n")}`,
      );
    }
    if (open && !open.reply && open.question) {
      contextLines.push(`Open question (${open.question.concept}): ${open.question.text}`);
      if (open.question.options) {
        contextLines.push(
          `Options:\n${open.question.options.map((o, i) => `${String.fromCharCode(65 + i)}) ${o}`).join("\n")}`,
        );
      }
      if (open.question.snippet) {
        contextLines.push(
          `Snippet (${open.question.snippet.language}):\n${open.question.snippet.code}`,
        );
      }
      if (open.question.code) {
        contextLines.push(
          `Code task (${open.question.code.language}) tests: ${open.question.code.tests.join(" | ")}`,
        );
      }
    }
    if (digest.draft) contextLines.push(`Learner's current editor draft:\n${digest.draft}`);
    contextLines.push(`Learner's side question: ${digest.text}`);
    const streamId = `s${++this.streamSeq}`;
    const streamer = this.createStreamer(emit, streamId, "text");
    const reply = await this.ask(
      emit,
      {
        systemPrompt: SIDE_SYSTEM_PROMPT,
        messages: [
          { role: "user", content: contextLines.join("\n\n"), timestamp: this.deps.now() },
        ],
      },
      streamer.onEvent,
    );
    await streamer.drain();
    if (!reply.ok) {
      await streamer.resetIfSent();
      await this.call(emit, "agentText", {
        text: `The tutor could not answer that side question (${reply.problem}). ${loginStep(reply)}`,
      });
      return;
    }
    const text = reply.message.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");
    await this.call(emit, "agentText", { text });
  }

  private async answer(digest: Digest, emit: EmitTurnMove): Promise<void> {
    this.askHistory.push({ role: "user", content: digest.text, timestamp: this.deps.now() });
    const streamId = `s${++this.streamSeq}`;
    const streamer = this.createStreamer(emit, streamId, "text");
    const reply = await this.ask(
      emit,
      {
        systemPrompt: ASK_SYSTEM_PROMPT,
        messages: this.askHistory,
      },
      streamer.onEvent,
    );
    await streamer.drain();
    if (!reply.ok) {
      await streamer.resetIfSent();
      this.askHistory.pop();
      await this.call(emit, "agentText", {
        text: `The tutor could not answer (${reply.problem}). ${loginStep(reply)}Send the question again.`,
      });
      return;
    }
    this.askHistory.push(reply.message);
    const text = reply.message.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");
    await this.call(emit, "agentText", { text });
  }

  // Coalesce streaming deltas into single-flight IPC calls so streaming stays smooth without
  // flooding the Unix socket or interleaving frames. Never throws on stream push failure.
  private createStreamer(emit: EmitTurnMove, streamId: string, channel: "explain" | "text") {
    let buffered = "";
    let pendingStatus: string | undefined;
    let sentAny = false;
    let inFlight: Promise<void> | undefined;

    const flush = (): void => {
      if (inFlight !== undefined) return;
      if (buffered.length === 0 && pendingStatus === undefined) return;
      const run = async () => {
        while (buffered.length > 0 || pendingStatus !== undefined) {
          if (buffered.length > 0) {
            const delta = buffered;
            buffered = "";
            sentAny = true;
            await this.call(emit, "agentStream", { streamId, channel, delta }).catch(() => {});
          }
          if (pendingStatus !== undefined) {
            const label = pendingStatus;
            pendingStatus = undefined;
            await this.call(emit, "agentStatus", { label }).catch(() => {});
          }
        }
      };
      inFlight = run().finally(() => {
        inFlight = undefined;
      });
    };

    const onEvent = (ev: ModelStreamEvent): void => {
      if (channel === "explain" && ev.type === "explain_delta") {
        buffered += ev.delta;
        flush();
      } else if (channel === "text" && ev.type === "text_delta") {
        buffered += ev.delta;
        flush();
      } else if (ev.type === "status") {
        pendingStatus = ev.label;
        flush();
      }
    };

    return {
      onEvent,
      drain: async (): Promise<void> => {
        flush();
        while (inFlight !== undefined) await inFlight;
      },
      resetIfSent: async (): Promise<void> => {
        buffered = "";
        pendingStatus = undefined;
        if (!sentAny) return;
        sentAny = false;
        await this.call(emit, "agentStream", { streamId, reset: true }).catch(() => {});
      },
    };
  }

  // One model request, with its measured usage reported to the daemon's cost meter.
  private async ask(
    emit: EmitTurnMove,
    context: Parameters<ModelCall>[0],
    onEvent?: (ev: ModelStreamEvent) => void,
  ): Promise<{ ok: true; message: AssistantMessage } | Failure> {
    let message: AssistantMessage;
    try {
      message = await this.deps.model(context, onEvent);
    } catch (e) {
      return {
        ok: false,
        problem: e instanceof Error ? e.message : String(e),
        ...(e instanceof SignInRejected ? { fix: e.fix } : {}),
      };
    }
    await this.call(emit, "reportUsage", usageOf(message));
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      return {
        ok: false,
        problem: message.errorMessage ?? `the model request ended: ${message.stopReason}`,
      };
    }
    return { ok: true, message };
  }

  private call(
    emit: EmitTurnMove,
    method: string,
    params: Record<string, unknown>,
  ): Promise<DispatchResponse> {
    return emit({ kind: "dispatch", call: { method, params } }, this.deps.now());
  }
}

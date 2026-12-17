import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FauxProviderHandle,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Digest, DispatchResponse } from "@tuitor/schemas";
import type {
  ConversationEntry,
  DispatchCall,
  DispatchMove,
  EmitMove,
  EmitTurnMove,
  PiConnEmitters,
  PiSessionDeps,
  ProviderModelConfig,
  TraceTimer,
} from "../src/index";
import {
  accumulateTutorTurn,
  assemble,
  assertContextFits,
  buildFrozenContext,
  ContextBudgetError,
  compact,
  createPiAgent,
  createPiSession,
  ensureContextFits,
  inTurnToolTail,
  probeModel,
  toolActivityExtension,
  toolHistoryOf,
  traceForwardExtension,
} from "../src/index";

// The pi adapter tests, driven by pi's *faux provider* — a fake model that returns scripted
// assistant turns with no network call. This is the zero-token path the test mandate names: the
// whole adapter (tool registration, the typebox tool seam, the ContextAssembler context hook, the
// pi session file) runs against a real AgentSession with no API call. A model runtime serving the
// faux provider is injected via PiSessionDeps.modelRuntime; production builds its runtime from the
// env config instead (ADR-0011).

const PROVIDER = "faux";
const MODEL = "faux-1";
const CONFIG: ProviderModelConfig = {
  auth: "apiKey",
  provider: PROVIDER,
  model: MODEL,
  apiKey: "not-used-by-faux",
  contextBudget: 150_000,
};

let dir: string;
let reg: FauxProviderHandle;
let runtime: ModelRuntime;

// A pi model runtime serving only the given faux provider: no credential file, no models.json, no
// network — the session resolves config.provider/model through it exactly as production does.
async function fauxRuntime(handle: FauxProviderHandle): Promise<ModelRuntime> {
  const rt = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
  });
  rt.registerNativeProvider(handle.provider);
  return rt;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-pi-"));
  reg = fauxProvider({
    provider: PROVIDER,
    api: "anthropic-messages",
    models: [{ id: MODEL, contextWindow: 200_000, maxTokens: 4096 }],
  });
  runtime = await fauxRuntime(reg);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Stand up a faux-backed pi session with a recording emit. The emit records every Dispatch move
// and answers with a caller-supplied response (a Refusal by default), so a tutoring tool round-
// trips exactly as it would against the live daemon — without one.
function makeSession(opts?: {
  budget?: number;
  conversation?: unknown[];
  respond?: (m: DispatchMove) => unknown;
  onUsage?: (u: { inputTokens: number; outputTokens: number; costUsd?: number }) => void;
  emitText?: (text: string) => void;
  emitToolActivity?: (op: {
    phase: "start" | "end";
    id: string;
    name: string;
    summary?: string;
    ok?: boolean;
    ms?: number;
  }) => void;
}) {
  const emitted: DispatchMove[] = [];
  const emit: EmitMove = async (move) => {
    emitted.push(move);
    const result = opts?.respond?.(move) ?? {
      outcome: "refusal",
      refusal: {
        refused: move.call.method,
        reason: "no attempt yet",
        permitted: [{ method: "hint", description: "level 1" }],
      },
    };
    return { protocolVersion: 1, callId: "c", elapsedMs: 0, result } as Awaited<
      ReturnType<EmitMove>
    >;
  };
  const frozen = buildFrozenContext("learner: fresh", PROVIDER);
  return {
    emitted,
    create: () =>
      createPiSession({
        config: { ...CONFIG, contextBudget: opts?.budget ?? CONFIG.contextBudget },
        dataDir: dir,
        emit,
        frozen,
        conversation: (opts?.conversation ?? []) as never,
        modelRuntime: runtime,
        onUsage: opts?.onUsage,
        emitText: opts?.emitText,
        emitToolActivity: opts?.emitToolActivity,
      }),
  };
}

describe("pi adapter — only tutoring tools are exposed", () => {
  test("the model sees the tutoring tools and none of pi's coding tools", async () => {
    reg.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const { create } = makeSession();
    const { session } = await create();
    const active = session.getActiveToolNames();
    expect(active).toContain("mayReveal");
    expect(active).toContain("propose");
    expect(active).toContain("ratify");
    // Pi's coding tools are excluded outright — never advertised to the model.
    for (const coding of ["read", "bash", "edit", "write", "grep", "find", "ls"]) {
      expect(active).not.toContain(coding);
    }
    expect(session.getAllTools().map((t) => t.name)).not.toContain("bash");
    session.dispose();
  });

  test("the tool list sent to the provider is EXACTLY the tutoring tools (no pi built-ins)", async () => {
    // What the provider receives, not what the session reports: pi's own extras (codemode, tool
    // search, MCP tools) would hand the tutor code execution and change the cached prefix. pi 1.10
    // declares tools on the transcript's system messages (toolsAdded / toolsRemoved).
    let sent: string[] = [];
    reg.setResponses([
      (ctx) => {
        const system = ctx.messages.flatMap((m) => (m.role === "system" ? [m] : []));
        const removed = new Set(system.flatMap((m) => (m.toolsRemoved ?? []).map((t) => t.name)));
        sent = system
          .flatMap((m) => (m.toolsAdded ?? []).map((t) => t.name))
          .filter((name) => !removed.has(name));
        return fauxAssistantMessage([fauxText("ok")]);
      },
    ]);
    const { create } = makeSession();
    const { session } = await create();
    await session.prompt("hi");
    const tutoring = buildFrozenContext("learner: fresh", PROVIDER).tools.map((t) => t.name);
    expect([...sent].sort()).toEqual([...tutoring].sort());
    session.dispose();
  });

  test("pi's idle cache warming is off: no model call the tutor loop did not make", async () => {
    // pi 1.10 defaults to re-sending the last request while the session is idle. After a turn that
    // default would schedule a warm; with the in-memory "off" setting nothing is scheduled.
    reg.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const { create } = makeSession();
    const { session } = await create();
    await session.prompt("hi");
    expect(session.cacheWarmingStatus).toEqual({
      state: "inactive",
      reason: "cache warming disabled",
    });
    session.dispose();
  });
});

describe("pi adapter — a tutoring tool round-trips a Dispatch move", () => {
  test("a tool call emits the move and the Refusal is handed back to the model", async () => {
    // Turn 1: the model calls mayReveal. Turn 2: it stops with text (no tool) so the loop ends.
    reg.setResponses([
      fauxAssistantMessage([fauxToolCall("mayReveal", { item: "i1" })]),
      fauxAssistantMessage([fauxText("taking the hint instead")]),
    ]);
    const { create, emitted } = makeSession();
    const { session } = await create();
    await session.prompt("just tell me");
    expect(emitted).toEqual([
      { kind: "dispatch", call: { method: "mayReveal", params: { item: "i1" } } },
    ]);
    // The Refusal reached the model as a tool result; the model continued (the second turn ran).
    expect(session.getLastAssistantText()).toContain("taking the hint");
    session.dispose();
  });

  test("a tool call with arguments the Zod checkpoint rejects emits no move", async () => {
    // The faux model calls ratify with a bad verdict; the Zod parse in callTool rejects it, so the
    // tool returns a validation error to the model and no move reaches the daemon.
    reg.setResponses([
      fauxAssistantMessage([fauxToolCall("ratify", { item: "i1", verdict: "definitely" })]),
      fauxAssistantMessage([fauxText("corrected")]),
    ]);
    const { create, emitted } = makeSession();
    const { session } = await create();
    await session.prompt("ratify it");
    expect(emitted).toHaveLength(0);
    session.dispose();
  });
});

describe("pi adapter — the ContextAssembler is wired as the context hook", () => {
  test("the provider sees exactly the assembled layout (frozen prefix, snapshot, Digest)", async () => {
    let seen: { role: string; content: string }[] | null = null;
    const factory: FauxResponseFactory = (ctx) => {
      seen = ctx.messages.map((m) => ({
        role: m.role,
        content:
          m.role === "system"
            ? JSON.stringify(m)
            : typeof m.content === "string"
              ? m.content
              : JSON.stringify(m.content),
      }));
      return fauxText("ok") as never;
    };
    reg.setResponses([factory]);
    const conversation = [
      {
        kind: "digest",
        digest: {
          version: 1,
          session: "s",
          reason: "learner_message",
          summaries: ["MARK borrow"],
          masteryDeltas: [{ concept: "closures", from: 0.4, to: 0.6 }],
        },
      },
    ];
    const { create } = makeSession({ conversation });
    const { session } = await create();
    await session.prompt("hi");
    expect(seen).not.toBeNull();
    const [system, ...rows] = seen as unknown as { role: string; content: string }[];
    // pi sends the resource loader's system prompt as its own leading system message.
    expect(system?.role).toBe("system");
    expect(system?.content).toContain("patient tutor");
    // The pedagogy prompt is also the frozen-prefix head (folded to a [system] block).
    expect(rows[0]?.content).toContain("[system]");
    expect(rows[0]?.content).toContain("patient tutor");
    // The session-stable profile snapshot follows.
    expect(rows[1]?.content).toContain("Learner profile (snapshot)");
    expect(rows[1]?.content).toContain("learner: fresh");
    // The Digest was injected on the cache-safe path with its mastery delta.
    const joined = rows.map((r) => r.content).join("\n");
    expect(joined).toContain("MARK borrow");
    expect(joined).toContain("closures 0.4→0.6");
    session.dispose();
  });

  test("the budget guard fires loud via the wake-boundary pre-check (assertContextFits)", () => {
    // pi swallows errors thrown inside its context hook, so the loud budget failure lives at the
    // wake boundary: assertContextFits() throws ContextBudgetError (naming compact()) BEFORE the
    // model is prompted. A budget of 1 cannot fit the frozen prefix.
    const deps = {
      config: { ...CONFIG, contextBudget: 1 },
      dataDir: dir,
      emit: (async () => ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      })) as never,
      frozen: buildFrozenContext("learner: fresh"),
      conversation: [] as never,
    };
    let err: unknown;
    try {
      assertContextFits(deps);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ContextBudgetError);
    expect((err as Error).message).toContain("compact()");
  });

  test("assertContextFits passes when the context is within budget", () => {
    const deps = {
      config: CONFIG,
      dataDir: dir,
      emit: (async () => ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      })) as never,
      frozen: buildFrozenContext("learner: fresh"),
      conversation: [] as never,
    };
    expect(() => assertContextFits(deps)).not.toThrow();
  });
});

describe("pi adapter — session files for warm-resume", () => {
  test("a pi session JSONL is written under the data dir (the warm-resume record)", async () => {
    reg.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const { create } = makeSession();
    const { session } = await create();
    await session.prompt("hi");
    expect(session.sessionFile).toBeDefined();
    // The session dir exists under our data dir, holding the model-layer record (ADR-0017).
    const sessionDir = join(dir, "pi-sessions");
    const files = readdirSync(sessionDir, { recursive: true }) as string[];
    expect(files.some((f) => f.endsWith(".jsonl"))).toBe(true);
    session.dispose();
  });
});

// Build a Digest the shared wake loop pushes into a port's turn. A wildcard shape — the pi
// port ignores reason/summaries beyond rendering them, so the test only needs a valid Digest.
function digest(over: Partial<Digest> = {}): Digest {
  return {
    version: 1,
    session: "s",
    reason: "learner_message",
    summaries: [],
    masteryDeltas: [],
    ...over,
  };
}

// A recording move-emitter + an ok DispatchResponse — the connection-bound `move` PiConnEmitters
// names, stubbed with no socket. `respond` lets a test refuse a specific method (the encode gate).
function recordingEmitters(opts?: {
  moves?: { call: DispatchCall; nowMs: number }[];
  respond?: (call: DispatchCall) => DispatchResponse["result"];
}): PiConnEmitters {
  return {
    move: async (call, nowMs) => {
      opts?.moves?.push({ call, nowMs });
      const result = opts?.respond?.(call) ?? { outcome: "ok", value: null };
      return { protocolVersion: 1, callId: "c", elapsedMs: 0, result } as DispatchResponse;
    },
  };
}

// Drive a port through the SAME wake loop step production runs: one clock advanced once per
// wake, the port's `turn` awaited with the wake's nowMs and the shared emit. This is exactly
// runWakeLoop's body, minus the socket — so the test exercises the unified seam, not a replica.
async function pumpWakes(
  port: { turn: (d: Digest, emit: EmitTurnMove, nowMs: number) => Promise<void> },
  digests: Digest[],
  emit: EmitTurnMove,
): Promise<void> {
  let t = 0;
  const clock = () => (t += 1);
  for (const d of digests) await port.turn(d, emit, clock());
}

describe("pi adapter — the injected clock advances per wake, not per move", () => {
  // The unified seam (audit candidate A): the pi loop sits behind AgentPort and is driven by the
  // SAME wake loop the scripted adapter is. The shared loop owns the clock — one tick per wake —
  // and the pi port stamps every move that wake emits with it. Two tool calls in a single turn
  // carry the SAME nowMs; the next wake advances it. This mirrors the scripted adapter (clock()
  // once per turn) so the two adapters journal a consistent, replay-honest cadence — not the old
  // per-move counter that misrepresented timing. Driving the REAL PiAgent.turn here, not a replica.
  test("two moves in one wake share a timestamp; a second wake advances it", async () => {
    // Wake 1: the model calls two tools, then stops. Wake 2: one tool, then stops.
    reg.setResponses([
      fauxAssistantMessage([
        fauxToolCall("mayReveal", { item: "a" }),
        fauxToolCall("mayReveal", { item: "b" }),
      ]),
      // Non-empty prose ends wake 1 cleanly (no blank-screen recovery fires, so the faux response
      // queue stays aligned to wakes); the prose rides the loop emit as a markdown mount we ignore.
      fauxAssistantMessage([fauxText("done wake 1")]),
      fauxAssistantMessage([fauxToolCall("mayReveal", { item: "c" })]),
      fauxAssistantMessage([fauxText("done wake 2")]),
    ]);

    const moves: { call: DispatchCall; nowMs: number }[] = [];
    const port = await createPiAgent({
      config: CONFIG,
      dataDir: dir,
      profileSnapshot: "learner: fresh",
      emitters: recordingEmitters({
        // Refuse mayReveal so it stays a Refusal (the model's tool result), exactly as the live
        // daemon would on a missing item.
        moves,
        respond: (call) =>
          call.method === "mayReveal"
            ? { outcome: "refusal", refusal: { refused: call.method, reason: "x", permitted: [] } }
            : { outcome: "ok", value: null },
      }),
      modelRuntime: runtime,
    });
    // The shared loop's emit carries the per-wake prose markdown mount; we ignore it here and assert
    // only the mayReveal stamps, which ride the pi session emit stamped with wake.now.
    const emit: EmitTurnMove = async () =>
      ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      }) as DispatchResponse;
    await pumpWakes(port, [digest(), digest()], emit);
    port.dispose();

    // Both mayReveal moves emitted during wake 1 share timestamp 1; the wake-2 move is stamped 2.
    // A per-move counter would have produced [1, 2, 3] instead.
    expect(moves.filter((m) => m.call.method === "mayReveal").map((m) => m.nowMs)).toEqual([
      1, 1, 2,
    ]);
  });
});

describe("pi adapter — the pi loop sits behind AgentPort, driven by the shared wake loop", () => {
  // The audit candidate A exit: PiAgent IS an AgentPort, and the SAME wake-loop step drives it the
  // scripted adapter is driven by. A wake whose model produces prose mounts it as a markdown card
  // through the wake loop's own emit (not the pi session emit) — proving the prose mount rides the
  // shared seam, and that the deterministic adapter could stand in for this same loop.
  test("a wake with prose mounts a markdown card through the shared loop emit", async () => {
    reg.setResponses([fauxAssistantMessage([fauxText("here is the lesson")])]);

    const port = await createPiAgent({
      config: CONFIG,
      dataDir: dir,
      profileSnapshot: "learner: fresh",
      emitters: recordingEmitters(),
      modelRuntime: runtime,
    });
    // The wake loop's emit: record every move the turn pushes through the shared seam.
    const loopMoves: DispatchCall[] = [];
    const emit: EmitTurnMove = async (move, _nowMs) => {
      if (move.kind === "dispatch") loopMoves.push(move.call);
      return {
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      } as DispatchResponse;
    };
    await pumpWakes(port, [digest()], emit);
    port.dispose();

    // The prose became a markdown mount, emitted through the wake loop's shared emit (the same
    // emit a scripted move would travel) — the pi port and the scripted port share one egress.
    expect(loopMoves).toHaveLength(1);
    expect(loopMoves[0]?.method).toBe("mount");
    const artifact = (
      loopMoves[0]?.params as { artifact?: { name?: string; props?: { text?: string } } }
    ).artifact;
    expect(artifact?.name).toBe("markdown");
    expect(artifact?.props?.text).toContain("here is the lesson");
  });

  // The swallowed-error regression guard. pi handles a failed model call internally — the turn ends
  // with an assistant message whose stopReason is "error" and it never throws out of prompt() — so a
  // naive loop mounts nothing and the renderer sits at "thinking…" forever. The turn must instead
  // surface ONE error card naming the failure, and must NOT fire the recovery nudge (a second model
  // call only repeats an unreachable-model error). See the modelErrorCard path in pi.ts.
  test("a model-call error surfaces an error card and skips the recovery nudge", async () => {
    // Exactly ONE faux response: if the recovery nudge fired (the bug), a second prompt would run
    // against an empty queue — so asserting one error-card mount also proves the nudge was skipped.
    reg.setResponses([
      fauxAssistantMessage([fauxText("")], {
        stopReason: "error",
        errorMessage: "No API key for provider: openai-codex",
      }),
    ]);

    const port = await createPiAgent({
      config: CONFIG,
      dataDir: dir,
      profileSnapshot: "learner: fresh",
      emitters: recordingEmitters(),
      modelRuntime: runtime,
    });
    const loopMoves: DispatchCall[] = [];
    const emit: EmitTurnMove = async (move, _nowMs) => {
      if (move.kind === "dispatch") loopMoves.push(move.call);
      return {
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      } as DispatchResponse;
    };
    await pumpWakes(port, [digest()], emit);
    port.dispose();

    expect(loopMoves).toHaveLength(1);
    expect(loopMoves[0]?.method).toBe("mount");
    const artifact = (
      loopMoves[0]?.params as { artifact?: { name?: string; props?: { text?: string } } }
    ).artifact;
    expect(artifact?.name).toBe("markdown");
    expect(artifact?.props?.text).toContain("can't reach the model");
    expect(artifact?.props?.text).toContain("No API key for provider: openai-codex");
  });
});

describe("pi adapter — config model resolution", () => {
  test("an unresolvable model fails loud (no faux model injected, registry has no match)", async () => {
    const emit: EmitMove = async () =>
      ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      }) as never;
    const frozen = buildFrozenContext("x");
    await expect(
      createPiSession({
        config: {
          auth: "apiKey",
          provider: "anthropic",
          model: "does-not-exist-xyz",
          apiKey: "x",
          contextBudget: 1000,
        },
        dataDir: dir,
        emit,
        frozen,
        conversation: [],
        // no model injected → must resolve via registry, which has no such model → loud throw.
      }),
    ).rejects.toThrow(/model not found/);
  });
});

describe("pi adapter — the cost meter (turn_end usage)", () => {
  test("each assistant turn reports its measured token usage to onUsage", async () => {
    // The faux provider attaches a real usage block to its assistant turns (pi computes it), so the
    // turn_end hook lifts measured numbers — not estimates — into the cost meter. No tool calls, so
    // one assistant turn fires one usage report.
    reg.setResponses([fauxAssistantMessage([fauxText("hello")])]);
    const reports: { inputTokens: number; outputTokens: number; costUsd?: number }[] = [];
    const { create } = makeSession({ onUsage: (u) => reports.push(u) });
    const { session } = await create();
    await session.prompt("teach me");
    expect(reports.length).toBeGreaterThanOrEqual(1);
    const total = reports.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0);
    expect(total).toBeGreaterThan(0);
    session.dispose();
  });

  test("a session WITHOUT an onUsage sink runs unchanged (the observer is opt-in)", async () => {
    // Registering no usage observer must not alter the adapter: the context hook and tools behave
    // exactly as before (the cache-safe prefix is untouched — the usage factory is separate).
    reg.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const { create } = makeSession();
    const { session } = await create();
    await session.prompt("teach me");
    expect(session.getLastAssistantText()).toContain("ok");
    session.dispose();
  });
});

describe("wake-loop — compact() fold on budget overflow (ensureContextFits)", () => {
  function bigDigestEntry(i: number): ConversationEntry {
    // A digest with a long summary so the head carries real bytes for the fold to relieve.
    return {
      kind: "digest",
      digest: {
        version: 1,
        session: "s",
        reason: "learner_message",
        summaries: [`turn ${i} ${"x".repeat(200)}`],
        masteryDeltas: [{ concept: `c${i}`, from: 0.1, to: 0.2 }],
      },
    };
  }

  function depsWith(conversation: ConversationEntry[], budget: number): PiSessionDeps {
    return {
      config: { ...CONFIG, contextBudget: budget },
      dataDir: dir,
      emit: (async () => ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      })) as never,
      frozen: buildFrozenContext("learner: fresh"),
      conversation,
    };
  }

  test("an over-budget context is folded in place and the retried check passes", () => {
    const conversation: ConversationEntry[] = [];
    for (let i = 0; i < 30; i++) conversation.push(bigDigestEntry(i));
    // A budget that the full conversation overflows but the folded one fits. Measure both.
    const frozen = buildFrozenContext("learner: fresh");
    const full = assemble(frozen, conversation, 10_000_000).usedTokens;
    const folded = assemble(frozen, compact([...conversation]), 10_000_000).usedTokens;
    const budget = Math.floor((full + folded) / 2);
    const deps = depsWith(conversation, budget);
    // Pre-fold it overflows; ensureContextFits folds the SAME array in place and the retry passes.
    expect(() => assertContextFits(deps)).toThrow(ContextBudgetError);
    expect(() => ensureContextFits(deps, conversation)).not.toThrow();
    // The shared array was mutated to the folded layout (the pi hook closes over this reference).
    expect(conversation.length).toBeLessThan(30);
    expect(conversation[0]?.kind).toBe("tutor");
  });

  test("a fold that still overflows surfaces the loud ContextBudgetError (the fold could not help)", () => {
    const conversation: ConversationEntry[] = [];
    for (let i = 0; i < 30; i++) conversation.push(bigDigestEntry(i));
    // A budget so small even the folded context overflows: the loud failure must stand, never a
    // silent truncation (ADR-0011).
    const deps = depsWith(conversation, 1);
    expect(() => ensureContextFits(deps, conversation)).toThrow(ContextBudgetError);
  });

  test("a non-budget error from the guard is rethrown, never swallowed as a fold trigger", () => {
    const conversation: ConversationEntry[] = [{ kind: "learner", text: "a" }];
    const deps = depsWith(conversation, 10_000_000);
    // Inject a guard that throws something other than ContextBudgetError; ensureContextFits must
    // not treat it as a fold trigger.
    const boom = new Error("not a budget error");
    const original = deps.frozen;
    Object.defineProperty(deps, "frozen", {
      get() {
        throw boom;
      },
    });
    expect(() => ensureContextFits(deps, conversation)).toThrow(boom);
    Object.defineProperty(deps, "frozen", { value: original });
  });
});

describe("wake-loop — tutor turns accumulate into the conversation", () => {
  test("a non-empty assistant turn is appended as a tutor entry; an empty one is not", () => {
    const conversation: ConversationEntry[] = [];
    accumulateTutorTurn(conversation, "explained borrowing");
    accumulateTutorTurn(conversation, "");
    expect(conversation).toEqual([{ kind: "tutor", text: "explained borrowing" }]);
  });

  test("through a real faux session: the tutor's prose lands in the conversation", async () => {
    // The regression: the live loop never appended assistant turns, so the conversation held only
    // Digests. Drive a real prompt, then accumulate its last assistant text exactly as the loop does.
    reg.setResponses([fauxAssistantMessage([fauxText("here is the lesson")])]);
    const conversation: ConversationEntry[] = [];
    const { create } = makeSession({ conversation });
    const { session } = await create();
    await session.prompt("teach me");
    accumulateTutorTurn(conversation, session.getLastAssistantText());
    expect(conversation.at(-1)).toEqual({ kind: "tutor", text: "here is the lesson" });
    session.dispose();
  });
});

describe("pi adapter — reasoning traces (THINKING-TRACES) ride the side channel, never a move", () => {
  // A reasoning model whose faux turns can carry a thinking block. The streamed thinking surfaces on
  // pi's message_update hook as thinking_start/thinking_delta/thinking_end; the trace extension forwards
  // the throttled accumulated text to emitTrace.
  const REASONING_MODEL = "faux-reasoning";

  // A timer whose flush fires immediately, so the end-to-end test forwards every accumulated update
  // deterministically with no real sleep (the throttle logic itself is unit-tested in trace.test.ts).
  function immediateTimer(): TraceTimer {
    return {
      schedule: (fn) => {
        fn();
        return undefined;
      },
      clear: () => {},
    };
  }

  test("a thinking block forwards reasoning text via emitTrace, and emits NO tutoring move", async () => {
    const r = fauxProvider({
      provider: "faux-r",
      api: "anthropic-messages",
      models: [{ id: REASONING_MODEL, contextWindow: 200_000, maxTokens: 4096, reasoning: true }],
    });
    r.setResponses([
      fauxAssistantMessage([
        fauxThinking("I should revisit ownership before moves"),
        fauxText("ok"),
      ]),
    ]);
    const traces: string[] = [];
    const emitted: DispatchMove[] = [];
    const emit: EmitMove = async (move) => {
      emitted.push(move);
      return {
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      } as Awaited<ReturnType<EmitMove>>;
    };
    const { session } = await createPiSession({
      config: { ...CONFIG, provider: "faux-r", model: REASONING_MODEL },
      dataDir: dir,
      emit,
      frozen: buildFrozenContext("learner: fresh"),
      conversation: [],
      modelRuntime: await fauxRuntime(r),
      emitTrace: (text) => traces.push(text),
      traceNow: () => 0,
      traceTimer: immediateTimer(),
    });
    await session.prompt("teach me");
    session.dispose();
    // The model's reasoning reached emitTrace…
    expect(traces.length).toBeGreaterThan(0);
    expect(traces.at(-1)).toContain("ownership");
    // …and it did so WITHOUT any tutoring move: a trace is a side channel, never an emitted Dispatch
    // move (the agent never journaled it as a move; the daemon-side test proves it is never journaled).
    expect(emitted).toHaveLength(0);
  });

  test("a session WITHOUT an emitTrace sink runs unchanged (the trace observer is opt-in)", async () => {
    // Registering no trace sink must not alter the adapter — the model's text still lands, the cache-safe
    // prefix is untouched (the trace factory is separate, like the cost-meter factory).
    const r = fauxProvider({
      provider: "faux-r2",
      api: "anthropic-messages",
      models: [{ id: REASONING_MODEL, contextWindow: 200_000, maxTokens: 4096, reasoning: true }],
    });
    r.setResponses([
      fauxAssistantMessage([fauxThinking("private reasoning"), fauxText("the lesson")]),
    ]);
    const { session } = await createPiSession({
      config: { ...CONFIG, provider: "faux-r2", model: REASONING_MODEL },
      dataDir: dir,
      emit: (async () => ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      })) as never,
      frozen: buildFrozenContext("learner: fresh"),
      conversation: [],
      modelRuntime: await fauxRuntime(r),
      // no emitTrace
    });
    await session.prompt("teach me");
    expect(session.getLastAssistantText()).toContain("the lesson");
    session.dispose();
  });
});

describe("inTurnToolTail — the current wake's tool calls/results ride along so the model sees its own progress", () => {
  // The context hook fires on every step of the agentic loop and returns the assembled context.
  // Without the in-turn tool tail the model never sees the moves it already made this wake and
  // loops forever (re-issuing the same call). Only the CURRENT wake's tail is carried — earlier
  // wakes stay summarized by their Digests (ADR-0011), so the cached prefix never grows with raw logs.
  type Msg = Parameters<typeof inTurnToolTail>[0][number];
  const m = (role: string): Msg => ({ role, content: [] }) as unknown as Msg;

  test("returns the messages after the last user (Digest) prompt — the current turn's tool tail", () => {
    const msgs = [
      m("user"), // an earlier wake's digest
      m("assistant"),
      m("toolResult"),
      m("user"), // THIS wake's digest
      m("assistant"), // openActivity call
      m("toolResult"),
    ] as Parameters<typeof inTurnToolTail>[0];
    expect(inTurnToolTail(msgs).map((x) => (x as { role: string }).role)).toEqual([
      "assistant",
      "toolResult",
    ]);
  });

  test("is empty on the first LLM call of a wake (no tool calls yet)", () => {
    const msgs = [m("user")] as Parameters<typeof inTurnToolTail>[0];
    expect(inTurnToolTail(msgs)).toEqual([]);
  });
});

describe("toolHistoryOf — a tutoring move becomes a compact tool-history entry (bug H1)", () => {
  const okResp = (value: unknown): DispatchResponse =>
    ({ protocolVersion: 1, callId: "c", elapsedMs: 0, result: { outcome: "ok", value } }) as never;
  const refusalResp = (reason: string): DispatchResponse =>
    ({
      protocolVersion: 1,
      callId: "c",
      elapsedMs: 0,
      result: { outcome: "refusal", refusal: { refused: "x", reason, permitted: [] } },
    }) as never;

  test("an ok move carries its salient id; a placeTrack carries the Subject", () => {
    const e = toolHistoryOf(
      { method: "placeTrack", params: { subject: "Rust" } },
      okResp({ handle: "track:rust" }),
    );
    // The salient id lands in `summary` only — NOT duplicated into argsDigest (which renderToolHistory
    // would append in parens, rendering `→ ok: Rust (Rust)`, the H1 bloat). One fingerprint, once.
    expect(e).toEqual({
      version: 1,
      method: "placeTrack",
      outcome: "ok",
      summary: "Rust",
    });
  });

  test("a syllabus move summarizes the Concept list (size + head) so a re-propose reads differently", () => {
    const e = toolHistoryOf(
      {
        method: "proposeSyllabus",
        params: { concepts: ["ownership", "borrows", "lifetimes", "drop"] },
      },
      okResp({}),
    );
    expect(e.outcome).toBe("ok");
    expect(e.summary).toContain("4 concepts");
    expect(e.summary).toContain("ownership, borrows, lifetimes");
  });

  test("a refusal entry carries the reason verbatim (what the agent must act on)", () => {
    const e = toolHistoryOf(
      { method: "propose", params: { proposal: { id: "i1" } } },
      refusalResp("mint the misconception first"),
    );
    expect(e).toEqual({
      version: 1,
      method: "propose",
      outcome: "refusal",
      summary: "mint the misconception first",
      argsDigest: "i1",
    });
  });
});

describe("pi adapter — the agent SEES its own prior wake's moves (bug H1 end-to-end)", () => {
  // The HIGHEST-leverage fix proven through the REAL PiAgent + shared wake loop: wake 1 places a Track
  // and proposes a Syllabus; wake 2's context (what the provider actually receives) must carry those
  // moves, so the agent stops re-bootstrapping (placeTrack×3 / proposeSyllabus×7 over three turns).
  test("turn 2's assembled context contains turn 1's placeTrack + proposeSyllabus moves", async () => {
    let wake2Context: string | null = null;
    // Wake 1: place a Track, propose a Syllabus, then stop with prose. Wake 2: a factory captures the
    // exact messages the provider receives, then stops.
    reg.setResponses([
      fauxAssistantMessage([
        fauxToolCall("placeTrack", { subject: "Rust" }),
        fauxToolCall("proposeSyllabus", {
          track: "track:rust",
          concepts: ["ownership", "borrows"],
        }),
      ]),
      fauxAssistantMessage([fauxText("planned the arc")]),
      (ctx) => {
        wake2Context = ctx.messages
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");
        return fauxText("continuing") as never;
      },
    ]);

    const port = await createPiAgent({
      config: CONFIG,
      dataDir: dir,
      profileSnapshot: "learner: fresh",
      emitters: recordingEmitters({
        respond: (call) =>
          call.method === "placeTrack"
            ? { outcome: "ok", value: { handle: "track:rust" } }
            : { outcome: "ok", value: null },
      }),
      modelRuntime: runtime,
    });
    const emit: EmitTurnMove = async () =>
      ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      }) as DispatchResponse;
    await pumpWakes(
      port,
      [digest({ summaries: ["teach me Rust"] }), digest({ summaries: ["go on"] })],
      emit,
    );
    port.dispose();

    expect(wake2Context).not.toBeNull();
    const text = wake2Context as unknown as string;
    // Wake 2 reads wake 1's recorded moves — the re-bootstrap churn cannot happen.
    expect(text).toContain("placeTrack → ok");
    expect(text).toContain("proposeSyllabus → ok");
  });
});

describe("pi adapter — progress forwarding (PUX §6) rides the side channel, never the prefix", () => {
  // A timer whose flush fires immediately, so the streamed prose forwards deterministically with no real
  // sleep (the throttle window logic itself is unit-tested in trace.test.ts).
  function immediateTimer(): TraceTimer {
    return {
      schedule: (fn) => {
        fn();
        return undefined;
      },
      clear: () => {},
    };
  }

  test("streaming final prose is forwarded via emitText (text_* routed into the second throttle)", async () => {
    // pi streams the model's FINAL prose as text_start/text_delta/text_end on message_update; the extended
    // traceForwardExtension routes those into a SECOND throttle → emitText. The first throttle (thinking)
    // is untouched. No reasoning block here, so emitText carries the prose and nothing leaks to emitTrace.
    reg.setResponses([
      fauxAssistantMessage([fauxText("binary search throws away half the range")]),
    ]);
    const proses: string[] = [];
    const traces: string[] = [];
    const { session } = await createPiSession({
      config: CONFIG,
      dataDir: dir,
      emit: (async () => ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      })) as never,
      frozen: buildFrozenContext("learner: fresh"),
      conversation: [],
      modelRuntime: runtime,
      emitTrace: (t) => traces.push(t),
      emitText: (t) => proses.push(t),
      traceNow: () => 0,
      traceTimer: immediateTimer(),
    });
    await session.prompt("teach me");
    session.dispose();
    expect(proses.length).toBeGreaterThan(0);
    expect(proses.at(-1)).toContain("half the range");
    // The prose went to emitText, not emitTrace — the two throttles are independent.
    expect(traces).toHaveLength(0);
  });

  test("a tool call forwards a start row then an end row with ok + duration, keyed by id", async () => {
    // The tool-activity factory observes pi's tool_execution_start/end and emits one CanvasOp payload per
    // phase, keyed by the tool-call id so the renderer mutates one row in place. The duration is clocked off
    // the injected traceNow (start→end), so it is deterministic here. The model calls mayReveal then stops.
    reg.setResponses([
      fauxAssistantMessage([fauxToolCall("mayReveal", { item: "i1" })]),
      fauxAssistantMessage([fauxText("ok")]),
    ]);
    const rows: { phase: string; id: string; name: string; ok?: boolean; ms?: number }[] = [];
    let clock = 0;
    const { session } = await createPiSession({
      config: CONFIG,
      dataDir: dir,
      emit: (async () => ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      })) as never,
      frozen: buildFrozenContext("learner: fresh"),
      conversation: [],
      modelRuntime: runtime,
      // Advance the clock on each read so end - start is a positive, deterministic duration.
      traceNow: () => (clock += 5),
      emitToolActivity: (op) => rows.push(op),
    });
    await session.prompt("just tell me");
    session.dispose();
    const start = rows.find((r) => r.phase === "start");
    const end = rows.find((r) => r.phase === "end");
    expect(start?.name).toBe("mayReveal");
    expect(end?.name).toBe("mayReveal");
    // The two rows share the tool-call id (the renderer mutates ONE row, never stacks a second).
    expect(start?.id).toBe(end?.id);
    expect(end?.ok).toBe(true);
    expect(end?.ms).toBeGreaterThan(0);
  });

  test("the FROZEN CONTEXT PREFIX is byte-identical with and without the forwarding factories (ADR-0011)", async () => {
    // The cache-safe guarantee: the progress forwarders are observers (separate extension factories), so the
    // exact message layout the provider sees must not move a byte whether or not they are wired. Capture the
    // assembled rows the context hook hands the provider in two otherwise-identical sessions.
    function capture(_opts: {
      emitText?: (t: string) => void;
      emitToolActivity?: (op: never) => void;
    }) {
      let seen: { role: string; content: string }[] | null = null;
      const factory: FauxResponseFactory = (ctx) => {
        seen = ctx.messages.map((m) => ({
          role: m.role,
          content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
        }));
        return fauxText("ok") as never;
      };
      reg.setResponses([factory]);
      return { factory, get: () => seen };
    }

    const a = capture({});
    const withoutSession = await createPiSession({
      config: CONFIG,
      dataDir: dir,
      emit: (async () => ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      })) as never,
      frozen: buildFrozenContext("learner: fresh"),
      conversation: [],
      modelRuntime: runtime,
    });
    await withoutSession.session.prompt("hi");
    const without = a.get();
    withoutSession.session.dispose();

    const b = capture({});
    const withSession = await createPiSession({
      config: CONFIG,
      dataDir: dir,
      emit: (async () => ({
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: { outcome: "ok", value: null },
      })) as never,
      frozen: buildFrozenContext("learner: fresh"),
      conversation: [],
      modelRuntime: runtime,
      // The new forwarding sinks wired — these must NOT change the prefix the provider sees.
      emitTrace: () => {},
      emitText: () => {},
      emitToolActivity: () => {},
    });
    await withSession.session.prompt("hi");
    const withFactories = b.get();
    withSession.session.dispose();

    expect(withFactories).not.toBeNull();
    expect(JSON.stringify(withFactories)).toBe(JSON.stringify(without));
  });

  test("the factory wiring stays byte-identical at the source level (no prefix-touching args)", () => {
    // A belt-and-suspenders pin: the trace factory's signature widened with an optional emitText sink and a
    // second throttle, and the tool-activity factory is wholly new — but neither touches the frozen context.
    // Building them with/without the prose sink yields the same shape (factory present; throttle present;
    // textThrottle only when emitText is wired), so registration is purely additive and observer-only.
    const noText = traceForwardExtension(() => {});
    const withText = traceForwardExtension(
      () => {},
      undefined,
      undefined,
      () => {},
    );
    expect(typeof noText.factory).toBe("function");
    expect(noText.textThrottle).toBeUndefined();
    expect(withText.textThrottle).toBeDefined();
    expect(typeof toolActivityExtension(() => {})).toBe("function");
  });
});

describe("pi adapter — propose-failure recovery (audit P0-6): a refused mount recovers within the wake", () => {
  // The wedge the live CAP session hit: a malformed/refused propose/mount leaves a blank screen if the model
  // gives up. The fix (PiAgent.turn): the tool failure reaches the model as a tool result inside one prompt;
  // if the wake still mounted nothing, the turn re-prompts ONCE so the model repairs and ends with a mount.
  // Here we drive the REAL PiAgent.turn through the shared wake-loop step — the production path, not a replica.
  test("a refused mount, then a recovery re-prompt, ends the wake with a successful mount", async () => {
    // Turn 1: the model mounts a cold quiz → the daemon REFUSES it (the encode-before-test gate). Turn 2:
    // after the refusal lands as a tool result, the model stops with NO prose and NO further mount — the
    // blank-screen wedge the audit describes. The recovery re-prompt then runs turn 3: it mounts a
    // worked-example the daemon accepts. The wake ends with something on screen — never a wedge.
    reg.setResponses([
      fauxAssistantMessage([
        fauxToolCall("mount", {
          handle: "h1",
          artifact: { kind: "prefab", name: "quiz", props: {} },
          placement: "flow",
        }),
      ]),
      // The model gives up after the refusal: an empty assistant turn (no prose, no mount). This is the
      // blank wake the recovery must rescue.
      fauxAssistantMessage([fauxText("")]),
      // The recovery re-prompt's turn: the model repairs and mounts a worked-example (an encoding event the
      // daemon accepts), then stops.
      fauxAssistantMessage([
        fauxToolCall("mount", {
          handle: "h2",
          artifact: { kind: "prefab", name: "worked-example", props: {} },
          placement: "flow",
        }),
      ]),
      fauxAssistantMessage([fauxText("")]),
    ]);

    // Refuse the cold quiz, accept the worked-example — exactly the live daemon's encode-before-test gate.
    // The pi port's session emit flips wake.mounted on ok internally; the test only records the mounts.
    const mounts: string[] = [];
    const port = await createPiAgent({
      config: CONFIG,
      dataDir: dir,
      profileSnapshot: "learner: fresh",
      emitters: recordingEmitters({
        respond: (call) => {
          if (call.method !== "mount") return { outcome: "ok", value: null };
          const name = (call.params as { artifact?: { name?: string } }).artifact?.name;
          mounts.push(String(name));
          return name === "quiz"
            ? {
                outcome: "refusal",
                refusal: {
                  refused: "mount",
                  reason: "no encoding this session",
                  permitted: [{ method: "mount", description: "mount a worked-example first" }],
                },
              }
            : { outcome: "ok", value: { mounted: true } };
        },
      }),
      modelRuntime: runtime,
    });

    // One wake through the shared loop step: PiAgent.turn prompts, sees nothing mounted (and no prose),
    // and re-prompts ONCE itself — the recovery is now inside the seam, not the test. The wake-loop
    // emit is only reached for trailing prose (none here); a valid ok response satisfies the seam.
    const emit: EmitTurnMove = async () => ({
      protocolVersion: 1,
      callId: "c",
      elapsedMs: 0,
      result: { outcome: "ok", value: null },
    });
    await pumpWakes(port, [digest({ summaries: ["teach me CAP theorem"] })], emit);
    port.dispose();

    // The cold quiz was refused, then the recovery turn mounted a worked-example that succeeded.
    expect(mounts).toEqual(["quiz", "worked-example"]);
  });
});

describe("probeModel — doctor's live model check", () => {
  test("a model pi's catalog does not list fails without a network call", async () => {
    const result = await probeModel(
      {
        auth: "apiKey",
        provider: "anthropic",
        model: "no-such-model",
        apiKey: "x",
        contextBudget: 1000,
      },
      dir,
    );
    expect(result).toEqual({
      ok: false,
      detail: "anthropic/no-such-model is not in pi's model catalog",
    });
  });
});

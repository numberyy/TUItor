import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  registerFauxProvider,
} from "@earendil-works/pi-ai";
import type {
  ConversationEntry,
  DispatchMove,
  EmitMove,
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
  createPiSession,
  ensureContextFits,
  inTurnToolTail,
} from "../src/index";

// The pi adapter tests, driven by pi 0.79.1's *faux provider* — a fake model that returns scripted
// assistant turns with no network call. This is the zero-token path the test mandate names: the
// whole adapter (tool registration, the typebox tool seam, the ContextAssembler context hook, the
// pi session file) runs against a real AgentSession with no API call. The faux model is injected
// via PiSessionDeps.model; production resolves the one model from env config instead (ADR-0011).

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
let reg: ReturnType<typeof registerFauxProvider>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-pi-"));
  reg = registerFauxProvider({
    provider: PROVIDER,
    api: "anthropic-messages",
    models: [{ id: MODEL, contextWindow: 200_000, maxTokens: 4096 }],
  });
});

afterEach(() => {
  reg.unregister();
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
  const frozen = buildFrozenContext("learner: fresh");
  return {
    emitted,
    create: () =>
      createPiSession({
        config: { ...CONFIG, contextBudget: opts?.budget ?? CONFIG.contextBudget },
        dataDir: dir,
        emit,
        frozen,
        conversation: (opts?.conversation ?? []) as never,
        model: reg.getModel(MODEL),
        onUsage: opts?.onUsage,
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
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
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
    const rows = seen as unknown as { role: string; content: string }[];
    // The pedagogy prompt is the frozen-prefix head (folded to a [system] block).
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

describe("pi adapter — the injected clock advances per wake, not per move", () => {
  // runPiAgent stamps every Dispatch move with the wake's timestamp (one prompt = one wake),
  // so two tool calls in a single turn carry the SAME nowMs, and the next wake advances it.
  // This mirrors the scripted adapter (clock() once per turn) so the two adapters journal a
  // consistent, replay-honest cadence — not the old per-move counter that misrepresented timing.
  test("two moves in one wake share a timestamp; a second wake advances it", async () => {
    // Wake 1: the model calls two tools, then stops. Wake 2: one tool, then stops.
    reg.setResponses([
      fauxAssistantMessage([
        fauxToolCall("mayReveal", { item: "a" }),
        fauxToolCall("mayReveal", { item: "b" }),
      ]),
      fauxAssistantMessage([fauxText("done wake 1")]),
      fauxAssistantMessage([fauxToolCall("mayReveal", { item: "c" })]),
      fauxAssistantMessage([fauxText("done wake 2")]),
    ]);

    // Replicate runPiAgent's clock wiring exactly: a per-wake counter read by `monotonic`,
    // advanced once per prompt (per wake).
    let wake = 0;
    const monotonic = () => wake;
    const stamps: number[] = [];
    const emit: EmitMove = async (move) => {
      stamps.push(monotonic());
      return {
        protocolVersion: 1,
        callId: "c",
        elapsedMs: 0,
        result: {
          outcome: "refusal",
          refusal: { refused: move.call.method, reason: "x", permitted: [] },
        },
      } as Awaited<ReturnType<EmitMove>>;
    };
    const { session } = await createPiSession({
      config: CONFIG,
      dataDir: dir,
      emit,
      frozen: buildFrozenContext("learner: fresh"),
      conversation: [],
      model: reg.getModel(MODEL),
    });

    wake += 1;
    await session.prompt("wake one");
    wake += 1;
    await session.prompt("wake two");
    session.dispose();

    // Both moves emitted during wake 1 share timestamp 1; the wake-2 move is stamped 2. A
    // per-move counter would have produced [1, 2, 3] instead.
    expect(stamps).toEqual([1, 1, 2]);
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
    const r = registerFauxProvider({
      provider: "faux-r",
      api: "anthropic-messages",
      models: [{ id: REASONING_MODEL, contextWindow: 200_000, maxTokens: 4096, reasoning: true }],
    });
    try {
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
        model: r.getModel(REASONING_MODEL),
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
    } finally {
      r.unregister();
    }
  });

  test("a session WITHOUT an emitTrace sink runs unchanged (the trace observer is opt-in)", async () => {
    // Registering no trace sink must not alter the adapter — the model's text still lands, the cache-safe
    // prefix is untouched (the trace factory is separate, like the cost-meter factory).
    const r = registerFauxProvider({
      provider: "faux-r2",
      api: "anthropic-messages",
      models: [{ id: REASONING_MODEL, contextWindow: 200_000, maxTokens: 4096, reasoning: true }],
    });
    try {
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
        model: r.getModel(REASONING_MODEL),
        // no emitTrace
      });
      await session.prompt("teach me");
      expect(session.getLastAssistantText()).toContain("the lesson");
      session.dispose();
    } finally {
      r.unregister();
    }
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

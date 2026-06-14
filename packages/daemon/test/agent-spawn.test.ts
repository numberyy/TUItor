import { describe, expect, test } from "bun:test";
import type { CanvasOp } from "@tuitor/schemas";
import type { AgentHandle, AgentSpawnConfig } from "../src/index";
import { Dispatch, openDb, Registrar } from "../src/index";
import { req } from "./helpers";

// The daemon's per-session agent spawn (ADR-0017, design §2): startAgent spawns and tracks the
// agent CHILD for a live session, idempotent (one per session), reaped on closeSession + shutdown,
// respawned on an unexpected crash under a capped backoff. The real supervisor Bun.spawns the agent
// entry by PATH (never imports @tuitor/agent). These tests inject a STUB spawn — a controllable,
// token-free handle — so no real process or terminal is touched and the lifecycle is asserted
// directly (the pi agent is not part of byte-stable replay, like the judge/mcp children).

type StubAgent = AgentHandle & {
  config: AgentSpawnConfig;
  stopped: boolean;
};

// A spawn seam that records every spawn and lets a test drive stop. Returns the factory plus the
// list of spawned stubs so a test can assert the config and the stop lifecycle.
function stubSpawn() {
  const spawned: StubAgent[] = [];
  const spawn = (config: AgentSpawnConfig): AgentHandle => {
    const stub: StubAgent = {
      config,
      stopped: false,
      pid: () => (stub.stopped ? null : 1234),
      spawns: () => 1,
      gaveUp: () => false,
      stop: async () => {
        stub.stopped = true;
      },
    };
    spawned.push(stub);
    return stub;
  };
  return { spawn, spawned };
}

function openSession(db: ReturnType<typeof openDb>, session: string) {
  const reg = new Registrar(db, () => 1);
  const hasTrack = db.query<{ id: string }, []>("SELECT id FROM tracks WHERE id = 't'").get();
  if (!hasTrack) reg.openTrack("t", "Rust", session, false);
  reg.openSession(session, "t", false);
}

function startAgent(
  d: Dispatch,
  session: string,
  nowMs: number,
  callId: string,
  params: unknown = {},
) {
  return d.handle(req("startAgent", params, nowMs, callId, session));
}

describe("startAgent — spawn + config", () => {
  test("startAgent spawns the agent with the session, socket, data dir, and default pi adapter", () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/tuitord.sock",
      dataDir: "/data/tuitor",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    const res = startAgent(d, "s", 10, "c0");
    expect(res.result.outcome).toBe("ok");
    if (res.result.outcome === "ok") expect(res.result.value).toEqual({ spawned: true });
    expect(sp.spawned).toHaveLength(1);
    expect(sp.spawned[0]?.config).toMatchObject({
      session: "s",
      socketPath: "/run/tuitord.sock",
      dataDir: "/data/tuitor",
      adapter: "pi",
    });
  });

  test("a scripted adapter is carried through (zero-token test driver)", () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    startAgent(d, "s", 10, "c0", { adapter: "scripted" });
    expect(sp.spawned[0]?.config.adapter).toBe("scripted");
  });

  test("startAgent is idempotent: a second call for a live session does not double-spawn", () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    const first = startAgent(d, "s", 10, "c0");
    const second = startAgent(d, "s", 11, "c1");
    expect(first.result.outcome).toBe("ok");
    if (first.result.outcome === "ok") expect(first.result.value).toEqual({ spawned: true });
    if (second.result.outcome === "ok") expect(second.result.value).toEqual({ spawned: false });
    expect(sp.spawned).toHaveLength(1); // still one child
  });

  test("the agent child is reaped when its session closes", async () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    startAgent(d, "s", 10, "c0");
    expect(sp.spawned[0]?.stopped).toBe(false);
    d.handle(req("closeSession", { session: "s" }, 11, "c1", "s"));
    // stopAgent is fire-and-forget (void handle.stop()); let the microtask settle.
    await Bun.sleep(0);
    expect(sp.spawned[0]?.stopped).toBe(true);
  });

  test("after a close, a fresh startAgent spawns a NEW child (the registry was cleared)", async () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    startAgent(d, "s", 10, "c0");
    d.handle(req("closeSession", { session: "s" }, 11, "c1", "s"));
    await Bun.sleep(0);
    // closeSession cleared the agents-registry entry, so a fresh startAgent for the same session is
    // a brand new child, not the idempotent no-op path (which would return spawned:false).
    const again = startAgent(d, "s", 12, "c2");
    if (again.result.outcome === "ok") expect(again.result.value).toEqual({ spawned: true });
    expect(sp.spawned).toHaveLength(2);
  });

  test("stopAllAgents reaps every live child (daemon shutdown)", async () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "a");
    openSession(db, "b");
    startAgent(d, "a", 10, "c0");
    startAgent(d, "b", 11, "c1");
    await d.stopAllAgents();
    expect(sp.spawned.map((s) => s.stopped)).toEqual([true, true]);
  });
});

// F-GIVEUP: when the supervisor gives up (crash-loop ceiling), dispatch must DROP the session from
// its agents registry, or a later startAgent is the idempotent no-op and the session can never
// restart its agent. The stub exposes the onGiveUp dispatch wired so the test fires the give-up, then
// asserts a fresh startAgent respawns. Mutation-check: remove the `this.agents.delete(session)` from
// the onGiveUp wiring and the second startAgent returns spawned:false (the dead entry wedges it).
describe("startAgent — crash-loop give-up (F-GIVEUP)", () => {
  function giveUpSpawn() {
    const spawned: (StubAgent & { giveUp: () => void })[] = [];
    const spawn = (config: AgentSpawnConfig): AgentHandle => {
      const stub: StubAgent & { giveUp: () => void } = {
        config,
        stopped: false,
        pid: () => (stub.stopped ? null : 1234),
        spawns: () => 1,
        gaveUp: () => false,
        stop: async () => {
          stub.stopped = true;
        },
        // Fire the supervisor's give-up the way the real supervisor does — through the onGiveUp
        // callback dispatch passed into the spawn config.
        giveUp: () => config.onGiveUp?.(11),
      };
      spawned.push(stub);
      return stub;
    };
    return { spawn, spawned };
  }

  test("on give-up the session is dropped from the registry so a fresh startAgent respawns", () => {
    const sp = giveUpSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    startAgent(d, "s", 10, "c0");
    expect(sp.spawned).toHaveLength(1);
    // The supervisor crash-loops and gives up: dispatch must clear the registry entry.
    sp.spawned[0]?.giveUp();
    // A fresh startAgent now spawns a NEW child — not the idempotent no-op (spawned:false) the dead
    // entry would have forced.
    const again = startAgent(d, "s", 11, "c1");
    if (again.result.outcome === "ok") expect(again.result.value).toEqual({ spawned: true });
    expect(sp.spawned).toHaveLength(2);
  });

  // v0.5 LEGIBLE-AGENT-STATE (PART B): on give-up the daemon also pushes a `notice` CanvasOp STRAIGHT
  // to the session's live canvas sink, so the frame shows an actionable error instead of an eternal
  // "thinking…" when the agent crash-loops for a non-config cause. It is transient delivery — pushed
  // straight to the sink, never stored in the Canvas, never journaled — so a re-attach replays no stale
  // error. Mutation-check: drop the canvasSinks push in onGiveUp and the subscriber receives no notice.
  test("on give-up a transient notice CanvasOp is pushed to the session's live canvas sink (PART B)", () => {
    const sp = giveUpSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op)); // a live renderer attached to the session's canvas
    startAgent(d, "s", 10, "c0");
    expect(ops).toHaveLength(0); // nothing mounted yet — no snapshot, no ops
    sp.spawned[0]?.giveUp(); // the supervisor crash-loops and gives up
    // Exactly one transient notice reached the live sink — an error pointing the learner at doctor.
    expect(ops).toHaveLength(1);
    const op = ops[0];
    if (op?.type !== "notice") throw new Error("expected a notice op");
    expect(op.level).toBe("error");
    expect(op.text).toContain("tuitor doctor");
  });

  // The notice is NOT Canvas state: it is never stored in the mounts, so a renderer that subscribes
  // AFTER the give-up sees an empty late-attach snapshot (no stale error replayed). Mutation-check:
  // store the notice in this.canvas (instead of pushing straight to the sink) and a late subscriber
  // would replay it here → RED.
  test("the give-up notice is transient — a later subscriber replays no stale error (PART B)", () => {
    const sp = giveUpSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    startAgent(d, "s", 10, "c0");
    sp.spawned[0]?.giveUp(); // gives up with NO canvas subscriber attached — the notice is dropped
    // A renderer attaches AFTER the give-up: its late-attach snapshot must be empty (the notice never
    // entered Canvas state, so it is gone — not replayed as a stale error).
    const late: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => late.push(op));
    expect(late).toHaveLength(0);
  });

  test("a give-up callback that arrives after a respawn does not evict the live successor", () => {
    const sp = giveUpSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    startAgent(d, "s", 10, "c0");
    sp.spawned[0]?.giveUp(); // first child gives up → entry cleared
    startAgent(d, "s", 11, "c1"); // a fresh child registers
    sp.spawned[0]?.giveUp(); // a late give-up from the DEAD first child must not evict the successor
    // The successor is still registered: a second startAgent is the idempotent no-op.
    const again = startAgent(d, "s", 12, "c2");
    if (again.result.outcome === "ok") expect(again.result.value).toEqual({ spawned: false });
    expect(sp.spawned).toHaveLength(2);
  });
});

describe("startAgent — refusals", () => {
  test("a session never opened in the Registrar is refused, never a spawn (F-STARTAGENT)", () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    // No openSession: a stale/typo id must not spawn a stray agent against a non-session.
    const res = startAgent(d, "stale-typo-id", 10, "c0");
    expect(res.result.outcome).toBe("refusal");
    expect(sp.spawned).toHaveLength(0);
  });

  test("a session-less startAgent is a structured Refusal, never a spawn", () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    const res = d.handle(req("startAgent", {}, 10, "c0")); // no session in context
    expect(res.result.outcome).toBe("refusal");
    expect(sp.spawned).toHaveLength(0);
  });

  test("a daemon with no socket path cannot spawn — spawned:false, never against a missing socket", () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db); // no spawn config: an in-memory test Dispatch
    openSession(db, "s");
    const res = startAgent(d, "s", 10, "c0");
    expect(res.result.outcome).toBe("ok");
    if (res.result.outcome === "ok") expect(res.result.value).toEqual({ spawned: false });
    expect(sp.spawned).toHaveLength(0);
  });

  test("a malformed adapter Refuses at the params seam", () => {
    const sp = stubSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, undefined, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    const res = startAgent(d, "s", 10, "c0", { adapter: "bogus" });
    expect(res.result.outcome).toBe("refusal");
    expect(sp.spawned).toHaveLength(0);
  });
});

// THINKING-TRACES (daemon side): the agent forwards the model's throttled reasoning via the agentTrace
// route; the daemon pushes it STRAIGHT to the session's live canvas sink as a transient `trace` CanvasOp.
// It is NOT Canvas state and NOT journaled — a transient side channel, exactly like the give-up notice.
function traceReq(
  session: string | undefined,
  text: string,
  nowMs: number,
  callId: string,
  caller = "agent",
) {
  return req("agentTrace", { text }, nowMs, callId, session, caller as "agent");
}

describe("agentTrace — transient reasoning-trace push (THINKING-TRACES)", () => {
  test("a trace pushes a transient `trace` CanvasOp straight to the session's live canvas sink", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op)); // a live renderer attached to the session's canvas
    const res = d.handle(traceReq("s", "I should revisit ownership", 10, "c0"));
    expect(res.result.outcome).toBe("ok");
    // Exactly one transient trace reached the live sink — the model's reasoning, folded dim under the
    // thinking line by the renderer.
    expect(ops).toHaveLength(1);
    const op = ops[0];
    if (op?.type !== "trace") throw new Error("expected a trace op");
    expect(op.text).toBe("I should revisit ownership");
  });

  // Local-first / cache discipline: a trace is NEVER journaled (it is intercepted before the transaction).
  // Mutation-check: route agentTrace through dispatch()/the journal and a row appears here → RED.
  test("a trace is NEVER journaled — no row records the reasoning text (local-first)", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    openSession(db, "s");
    d.subscribeCanvas("s", () => {});
    d.handle(traceReq("s", "the model's private reasoning", 10, "c0"));
    // No journal row carries the trace: the reasoning is rendered, never stored or egressed.
    const rows = d.journal.all();
    expect(rows.some((r) => r.request.method === "agentTrace")).toBe(false);
    expect(JSON.stringify(rows)).not.toContain("private reasoning");
  });

  // A trace is NOT Canvas state: it is never stored in the mounts, so a renderer that subscribes AFTER a
  // trace was pushed sees an empty late-attach snapshot (no stale reasoning replayed). Mutation-check:
  // store the trace in this.canvas instead of pushing straight to the sink and a late subscriber replays it → RED.
  test("a trace is transient — a later subscriber replays no stale reasoning", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    openSession(db, "s");
    d.handle(traceReq("s", "reasoning with NO subscriber attached", 10, "c0")); // dropped — no sink
    // A renderer attaches AFTER the trace: its late-attach snapshot must be empty (the trace never
    // entered Canvas state, so it is gone — not replayed as a stale reasoning line).
    const late: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => late.push(op));
    expect(late).toHaveLength(0);
  });

  test("a trace with no canvas subscriber is dropped, never an error", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    openSession(db, "s");
    // No subscribeCanvas: the push has nowhere to go and is silently dropped (correct, like every push).
    const res = d.handle(traceReq("s", "unheard reasoning", 10, "c0"));
    expect(res.result.outcome).toBe("ok");
  });

  test("a non-agent caller may not forward traces (agent-only side channel)", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    const res = d.handle(traceReq("s", "renderer trying to trace", 10, "c0", "renderer"));
    expect(res.result.outcome).toBe("refusal");
    expect(ops).toHaveLength(0); // nothing pushed — the refusal blocked it
  });

  test("a session-less trace Refuses, never a spurious push", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    const res = d.handle(traceReq(undefined, "no session", 10, "c0"));
    expect(res.result.outcome).toBe("refusal");
  });
});

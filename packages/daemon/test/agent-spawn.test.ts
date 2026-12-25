import { describe, expect, test } from "bun:test";
import type { LiveOp } from "@tuitor/schemas";
import type { AgentHandle, AgentSpawnConfig } from "../src/index";
import { Dispatch, openDb, Registrar } from "../src/index";
import { req } from "./helpers";

// The daemon's per-session agent spawn (ADR-0017, design §2) and the tutor's text side channel. The
// give-up test injects a STUB spawn — a controllable, token-free handle — so no real process or
// terminal is touched: the real crash loop takes about 29 s.

type StubAgent = AgentHandle & {
  config: AgentSpawnConfig;
  stopped: boolean;
};

function openSession(db: ReturnType<typeof openDb>, session: string) {
  const reg = new Registrar(db, () => 1);
  if (!reg.trackExists("t")) reg.openTrack("t", "Rust");
  reg.openSession(session, "t");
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

// F-GIVEUP: the supervisor gives up at the crash-loop ceiling. The stub exposes the onGiveUp that
// dispatch wired, so the test fires the give-up itself.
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

  // On give-up the daemon also pushes a `notice` op straight to the session's live sink, so the screen
  // shows an actionable error instead of an eternal "thinking…" when the agent crash-loops. It is
  // never journaled. Mutation-check: drop the liveSinks push in onGiveUp and the subscriber receives
  // no notice.
  test("on give-up a notice op is pushed to the session's live sink", () => {
    const sp = giveUpSpawn();
    const db = openDb(":memory:");
    const d = new Dispatch(db, {
      socketPath: "/run/s.sock",
      dataDir: "/data",
      spawn: sp.spawn,
    });
    openSession(db, "s");
    const ops: LiveOp[] = [];
    d.subscribeLive("s", (op) => ops.push(op));
    startAgent(d, "s", 10, "c0");
    expect(ops).toHaveLength(0);
    sp.spawned[0]?.giveUp(); // the supervisor crash-loops and gives up
    // Exactly one transient notice reached the live sink — an error pointing the learner at doctor.
    expect(ops).toHaveLength(1);
    const op = ops[0];
    if (op?.type !== "notice") throw new Error("expected a notice op");
    expect(op.level).toBe("error");
    expect(op.text).toContain("tuitor doctor");
  });
});

// A tutor that crashes gets the learner's unanswered words again from its restarted process. A refused
// turn answers nothing: the tutor tries again on the same Digest.
describe("a restarted tutor gets the Digests that its crashed process did not answer", () => {
  test("a refused turn answers no Digest; the tutor's text answers the oldest", () => {
    const db = openDb(":memory:");
    const spawn = (): AgentHandle => ({
      pid: () => 1,
      spawns: () => 1,
      gaveUp: () => false,
      stop: async () => {},
    });
    const d = new Dispatch(db, { socketPath: "/run/s.sock", dataDir: "/data", spawn });
    const learnTrack = { track: "t", topic: "Heaps", session: "s" };
    d.handle(req("learnTrack", learnTrack, 1, "c0", "s", "renderer"));
    startAgent(d, "s", 2, "c1");
    const first: string[] = [];
    const crash = d.subscribe("s", (digest) => first.push(digest.text));
    d.handle(req("answer", { kind: "text", text: "one" }, 3, "c2", "s", "renderer"));
    d.handle(req("answer", { kind: "text", text: "two" }, 4, "c3", "s", "renderer"));
    const refused = d.handle(req("tutorTurn", { turn: 99 }, 5, "c4", "s", "agent"));
    expect(refused.result.outcome).toBe("refusal");
    d.handle(textReq("s", "a reply", 6, "c5"));
    crash();
    const again: string[] = [];
    d.subscribe("s", (digest) => again.push(digest.text));
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect(again).toEqual(first.slice(1));
  });
});

// agentText (daemon side): the agent forwards tutor text that is not a turn (an `ask` answer, a failed
// turn); the daemon pushes it straight to the session's live sink as a `text` op. It is NOT journaled —
// a transient side channel, exactly like the give-up notice.
function textReq(
  session: string | undefined,
  text: string,
  nowMs: number,
  callId: string,
  caller = "agent",
) {
  return req("agentText", { text }, nowMs, callId, session, caller as "agent");
}

describe("agentText — transient tutor-text push", () => {
  // agentText is NEVER journaled (it is intercepted before the transaction). Mutation-check: route
  // agentText through dispatch()/the journal and a row appears here → RED.
  test("agentText is NEVER journaled — no row records the text", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    openSession(db, "s");
    d.subscribeLive("s", () => {});
    d.handle(textReq("s", "the model's private reasoning", 10, "c0"));
    const rows = d.journal.all();
    expect(rows.some((r) => r.request.method === "agentText")).toBe(false);
    expect(JSON.stringify(rows)).not.toContain("private reasoning");
  });

  test("a non-agent caller may not forward tutor text (agent-only side channel)", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    openSession(db, "s");
    const ops: LiveOp[] = [];
    d.subscribeLive("s", (op) => ops.push(op));
    const res = d.handle(textReq("s", "renderer trying to trace", 10, "c0", "renderer"));
    expect(res.result.outcome).toBe("refusal");
    expect(ops).toHaveLength(0); // nothing pushed — the refusal blocked it
  });

  test("agentStream and agentStatus push live ops ephemerally, NEVER write to SQLite journal, and refuse non-agent callers", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    openSession(db, "s");
    const ops: LiveOp[] = [];
    d.subscribeLive("s", (op) => ops.push(op));

    // Agent pushes stream_delta, tool_status, and stream_reset.
    expect(
      d.handle(
        req(
          "agentStream",
          { streamId: "s1", channel: "explain", delta: "Paged KV " },
          10,
          "st1",
          "s",
          "agent",
        ),
      ).result.outcome,
    ).toBe("ok");
    expect(
      d.handle(req("agentStatus", { label: "Building diagram…" }, 11, "st2", "s", "agent")).result
        .outcome,
    ).toBe("ok");
    expect(
      d.handle(req("agentStream", { streamId: "s1", reset: true }, 12, "st3", "s", "agent")).result
        .outcome,
    ).toBe("ok");

    expect(ops).toEqual([
      { type: "stream_delta", streamId: "s1", channel: "explain", delta: "Paged KV " },
      { type: "tool_status", label: "Building diagram…" },
      { type: "stream_reset", streamId: "s1" },
    ]);

    // Hard Spec 20 invariant: ZERO journal rows written!
    const rows = d.journal.all();
    expect(
      rows.some((r) => r.request.method === "agentStream" || r.request.method === "agentStatus"),
    ).toBe(false);
    expect(JSON.stringify(rows)).not.toContain("Paged KV");

    // Non-agent caller is refused cleanly.
    const bad = d.handle(
      req(
        "agentStream",
        { streamId: "s1", channel: "text", delta: "spoof" },
        13,
        "st4",
        "s",
        "renderer",
      ),
    );
    expect(bad.result.outcome).toBe("refusal");
    expect(ops).toHaveLength(3);
  });
});

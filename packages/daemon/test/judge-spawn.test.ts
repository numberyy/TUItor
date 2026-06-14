import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DispatchResponse, HandshakeReply, PROTOCOL_VERSION } from "@tuitor/schemas";
import type { AgentHandle, JudgeSpawnConfig } from "../src/index";
import { Dispatch, openDb } from "../src/index";
import { type DaemonRunHandle, runDaemon } from "../src/main";
import { type RawClient, rawConnect, socketPathOf } from "./server-helpers";

// The daemon's tuitor-judge supervisor (P1-5; ADR-0017). tuitor-judge is built/bin/tested but nothing
// spawned it in production — so judged explain-backs enqueued forever. startJudge spawns the daemon-wide
// judge child (by PATH, never importing @tuitor/agent), idempotent, reaped on shutdown, only when a
// judge is configured. The lifecycle tests inject a STUB superviseJudge; the end-to-end test runs a real
// daemon that auto-spawns the real scripted judge (zero tokens) and proves a judged attempt grades through.

type StubJudge = AgentHandle & { config: JudgeSpawnConfig; stopped: boolean };

function stubSupervise() {
  const spawned: StubJudge[] = [];
  const superviseJudge = (config: JudgeSpawnConfig): AgentHandle => {
    const stub: StubJudge = {
      config,
      stopped: false,
      pid: () => (stub.stopped ? null : 4321),
      spawns: () => 1,
      gaveUp: () => false,
      stop: async () => {
        stub.stopped = true;
      },
    };
    spawned.push(stub);
    return stub;
  };
  return { superviseJudge, spawned };
}

describe("daemon judge supervisor — lifecycle (stub)", () => {
  test("startJudge spawns once, idempotently, with the daemon socket", () => {
    const { superviseJudge, spawned } = stubSupervise();
    const d = new Dispatch(openDb(":memory:"), undefined, {
      socketPath: "/tmp/tuitor-judge-test.sock",
      dataDir: "/tmp/tuitor-judge-test",
      superviseJudge,
    });
    expect(d.startJudge()).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.config.socketPath).toBe("/tmp/tuitor-judge-test.sock");
    expect(spawned[0]?.config.adapter).toBe("anthropic");
    // A second call is a no-op (one judge per daemon).
    expect(d.startJudge()).toBe(false);
    expect(spawned).toHaveLength(1);
  });

  test("startJudge forwards the scripted adapter + script path when asked", () => {
    const { superviseJudge, spawned } = stubSupervise();
    const d = new Dispatch(openDb(":memory:"), undefined, {
      socketPath: "/tmp/tuitor-judge-test.sock",
      dataDir: "/tmp/tuitor-judge-test",
      superviseJudge,
    });
    d.startJudge("scripted", "/tmp/script.json");
    expect(spawned[0]?.config.adapter).toBe("scripted");
    expect(spawned[0]?.config.scriptPath).toBe("/tmp/script.json");
  });

  test("startJudge refuses without a socket path (an in-memory Dispatch cannot host a judge)", () => {
    const { superviseJudge, spawned } = stubSupervise();
    const d = new Dispatch(openDb(":memory:"), undefined, { superviseJudge });
    expect(d.startJudge()).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  test("a gave-up judge clears the handle (respawnable) and surfaces via judgeDown (F-GIVEUP)", async () => {
    // The supervisor's crash-loop give-up must NOT silently wedge the judge for the daemon's lifetime
    // (the asymmetry the finding named: startAgent dropped its dead handle, startJudge did not). Drive
    // the give-up by invoking the onGiveUp the daemon passed in; the handle is cleared so a fresh
    // startJudge respawns, and judgeDown() reports the loss so it is observable, not silent.
    const { superviseJudge, spawned } = stubSupervise();
    const d = new Dispatch(openDb(":memory:"), undefined, {
      socketPath: "/tmp/tuitor-judge-test.sock",
      dataDir: "/tmp/tuitor-judge-test",
      superviseJudge,
    });
    expect(d.startJudge()).toBe(true);
    expect(d.judgeDown()).toBe(false);
    // Simulate the supervisor hitting its ceiling and giving up.
    spawned[0]?.config.onGiveUp?.(4);
    expect(d.judgeDown()).toBe(true);
    // The dead handle was dropped, so a fresh startJudge respawns (the wedge the finding flagged is gone).
    expect(d.startJudge()).toBe(true);
    expect(spawned).toHaveLength(2);
    // A successful respawn clears the down flag.
    expect(d.judgeDown()).toBe(false);
  });

  test("stopAllAgents reaps the judge child", async () => {
    const { superviseJudge, spawned } = stubSupervise();
    const d = new Dispatch(openDb(":memory:"), undefined, {
      socketPath: "/tmp/tuitor-judge-test.sock",
      dataDir: "/tmp/tuitor-judge-test",
      superviseJudge,
    });
    d.startJudge();
    await d.stopAllAgents();
    expect(spawned[0]?.stopped).toBe(true);
    // After a reap, startJudge spawns a fresh one (the daemon was respawned/torn down cleanly).
    expect(d.startJudge()).toBe(true);
    expect(spawned).toHaveLength(2);
  });
});

// A real daemon that auto-spawns a scripted judge, end-to-end. The judge is a real OS process spawned
// by the daemon's own supervisor exactly as in production (ADR-0017), grading back through the same
// Dispatch front door. Zero API calls (scripted adapter, a fixed verdict from a fixture).
describe("daemon judge supervisor — grades through in production (real scripted judge)", () => {
  let daemon: DaemonRunHandle;
  let env: Record<string, string | undefined>;
  let dir: string;
  let scriptPath: string;
  let client: RawClient | undefined;

  const SESSION = "judge-spawn-it";
  const TRACK = "judge-spawn-trk";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tuitor-judge-spawn-"));
    scriptPath = join(dir, "judge-script.json");
    // A configured judge with NO API key (finding): an explicit scripted adapter is configured
    // independent of any key — its verdicts come from the fixture, so a key-less operator who sets
    // TUITOR_JUDGE_ADAPTER=scripted gets a real judge (the old key-gate silently dropped it). Strip any
    // ambient ANTHROPIC_API_KEY so this proves the keyless-scripted spawn, not a dummy-key workaround.
    env = {
      ...process.env,
      ANTHROPIC_API_KEY: undefined,
      TUITOR_DATA_DIR: dir,
      TUITOR_JUDGE_ADAPTER: "scripted",
      TUITOR_JUDGE_SCRIPT: scriptPath,
    };
  });

  afterEach(async () => {
    client?.close();
    await daemon?.stop();
    rmSync(dir, { recursive: true, force: true });
    client = undefined;
  });

  async function handshaken(): Promise<RawClient> {
    const c = await rawConnect(socketPathOf(env));
    c.send({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
    const reply = HandshakeReply.parse(await c.next());
    expect(reply.kind).toBe("welcome");
    return c;
  }

  test("a judged explain-back enqueued by a learner is drained and graded by the spawned judge", async () => {
    // The judge's scripted output: one confident solid verdict.
    writeFileSync(
      scriptPath,
      JSON.stringify([
        { verdict: "solid", misconceptions: [], confidence: 0.95, rationale: "clear" },
      ]),
    );
    daemon = await runDaemon(env);
    const c = await handshaken();
    client = c;

    let t = 1_000_000;
    const next = () => (t += 1000);
    const call = (
      method: string,
      params: unknown,
      caller: "agent" | "renderer" = "renderer",
    ): Promise<DispatchResponse> => {
      const reply = c.next();
      const nowMs = next();
      c.send({
        protocolVersion: PROTOCOL_VERSION,
        callId: `c-${nowMs}`,
        caller,
        method,
        params,
        context: { nowMs, session: SESSION },
      });
      return reply as Promise<DispatchResponse>;
    };

    await call("openTrack", { id: TRACK, topic: "Rust", session: SESSION });
    await call("openSession", { id: SESSION, track: TRACK });
    await call("upsertConcept", {
      id: "c1",
      label: "Own",
      track: TRACK,
      prereqs: [],
      session: SESSION,
    });
    await call("openActivity", { id: "a1", session: SESSION, kind: "lesson" });
    await call("propose", {
      proposal: {
        id: "e1",
        graderType: "judged",
        prompt: "Explain ownership.",
        body: {
          format: "explain_back",
          rubric: "say it back",
          judgeRubric: {
            version: 1,
            criteria: [{ id: "c", description: "explains it" }],
            confidenceThreshold: 0.7,
          },
        },
        hints: [
          { level: 1, text: "h1" },
          { level: 2, text: "h2" },
          { level: 3, text: "h3" },
        ],
        artifactRef: { artifact: "prefab", name: "explain", props: {} },
        conceptLinks: ["c1"],
        activityId: "a1",
      },
      session: SESSION,
    });
    await call("ratify", { item: "e1", verdict: "kept" });
    await call("schedule", { item: "e1" });
    await call("submitExplainBack", {
      item: "e1",
      response: "ownership moves on assignment",
      activity: "a1",
    });

    // One row sits on the judge queue before the judge drains it.
    const queued = await call("judgeDeferred", {});
    expect(queued.result.outcome === "ok" && (queued.result.value as unknown[]).length).toBe(1);

    // The daemon spawned the judge at startup (judge configured); it polls and drains. Wait for it.
    let drained = false;
    for (let i = 0; i < 200 && !drained; i++) {
      const res = await call("judgeDeferred", {});
      drained = res.result.outcome === "ok" && (res.result.value as unknown[]).length === 0;
      if (!drained) await Bun.sleep(50);
    }
    expect(drained).toBe(true);

    // The grade landed: the Item's FSRS schedule advanced (a judged Good recorded a rep).
    const state = await call("itemState", { item: "e1" });
    expect(state.result.outcome).toBe("ok");
    if (state.result.outcome === "ok") {
      const item = state.result.value as { fsrs?: { reps: number } } | null;
      expect((item?.fsrs?.reps ?? 0) >= 1).toBe(true);
    }
  }, 30_000);
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { superviseJudge } from "../src/index";
import { HINTS, REF } from "./helpers";
import { connectRenderer, type RendererClient, waitUntil } from "./integration-helpers";

// The scripted-judge integration suite over real OS processes (build-order step 5's deliverable): a
// real tuitord, a real tuitor-judge spawned and supervised exactly as in production (ADR-0017) with
// the deterministic ScriptedJudge adapter (zero API calls). The renderer-role client seeds a judged
// explain-back and enqueues it for the judge; the judge process drains the queue and grades it back
// through the same Dispatch front door as the `judge` caller. Effects are asserted from the daemon's
// own state (the grade landed), then both processes are torn down.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;
let scriptPath: string;
let renderer: RendererClient | undefined;
let judge: { stop: () => Promise<void> } | undefined;

const SESSION = "judge-it";
const TRACK = "judge-it-trk";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-judge-it-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  scriptPath = join(dir, "judge-script.json");
  daemon = await runDaemon(env);
});

afterEach(async () => {
  await judge?.stop();
  renderer?.close();
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
  judge = undefined;
  renderer = undefined;
});

const RUBRIC = {
  version: 1,
  criteria: [{ id: "c", description: "explains it" }],
  confidenceThreshold: 0.7,
};

// Seed a judged explain-back, schedule it, and enqueue the learner's explanation for the judge — all
// as the renderer (the CLI/learner side). Returns the injected clock so the caller keeps it monotonic.
async function seed(r: RendererClient): Promise<() => number> {
  let t = 1_000_000;
  const clock = () => (t += 1000);
  await r.call("openTrack", { id: TRACK, topic: "Rust", session: SESSION }, clock());
  await r.call("openSession", { id: SESSION, track: TRACK }, clock());
  await r.call("upsertConcept", { id: "c1", label: "Own", track: TRACK, prereqs: [] }, clock());
  await r.call("openActivity", { id: "a1", session: SESSION, kind: "lesson" }, clock());
  await r.call(
    "propose",
    {
      proposal: {
        id: "e1",
        graderType: "judged",
        prompt: "Explain ownership.",
        body: { format: "explain_back", rubric: "say it back", judgeRubric: RUBRIC },
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["c1"],
        activityId: "a1",
      },
    },
    clock(),
  );
  await r.call("ratify", { item: "e1", verdict: "kept" }, clock());
  await r.call("schedule", { item: "e1" }, clock());
  await r.call(
    "submitExplainBack",
    { item: "e1", response: "ownership moves on assignment", activity: "a1" },
    clock(),
  );
  return clock;
}

describe("scripted judge over real processes", () => {
  test("a connected judge drains the queue and grades the explain-back", async () => {
    // The judge's scripted output: one confident solid verdict.
    writeFileSync(
      scriptPath,
      JSON.stringify([
        { verdict: "solid", misconceptions: [], confidence: 0.95, rationale: "clear" },
      ]),
    );
    const r = await connectRenderer(daemon.paths.socketPath, SESSION);
    renderer = r;
    const clock = await seed(r);

    // One row is queued for the judge before it connects (the v0.1 defer default).
    const queued = await r.call("judgeDeferred", {}, clock());
    expect(queued.result.outcome === "ok" && (queued.result.value as unknown[]).length).toBe(1);

    // Spawn the supervised judge process with the scripted adapter — it polls and drains.
    judge = superviseJudge({
      socket: daemon.paths.socketPath,
      adapter: "scripted",
      scriptPath,
    });

    // Wait for the judge to grade and drain the row.
    await waitUntil(async () => {
      const res = await r.call("judgeDeferred", {}, clock());
      return res.result.outcome === "ok" && (res.result.value as unknown[]).length === 0;
    });

    // The grade landed: the Item has a scheduled FSRS state advanced by the judged Good.
    const state = await r.call("itemState", { item: "e1" }, clock());
    expect(state.result.outcome).toBe("ok");
    if (state.result.outcome === "ok") {
      const item = state.result.value as { fsrs?: { reps: number } } | null;
      // A judged Good on a due card records a rep (the FSRS schedule advanced).
      expect((item?.fsrs?.reps ?? 0) >= 1).toBe(true);
    }
  });

  test("a below-confidence verdict defers to the learner (no grade; notes attached)", async () => {
    writeFileSync(
      scriptPath,
      JSON.stringify([
        { verdict: "gaps", misconceptions: ["m"], confidence: 0.3, rationale: "unsure" },
      ]),
    );
    const r = await connectRenderer(daemon.paths.socketPath, SESSION);
    renderer = r;
    const clock = await seed(r);

    judge = superviseJudge({
      socket: daemon.paths.socketPath,
      adapter: "scripted",
      scriptPath,
    });

    // Wait for the judge to defer: the row stays, now carrying notes.
    await waitUntil(async () => {
      const res = await r.call("judgeDeferred", {}, clock());
      if (res.result.outcome !== "ok") return false;
      const rows = res.result.value as { notes?: { rationale: string } }[];
      return rows.length === 1 && rows[0]?.notes?.rationale === "unsure";
    });

    // The Item was NOT graded by the judge (no judged FSRS advance yet — the learner owes the grade).
    const state = await r.call("itemState", { item: "e1" }, clock());
    if (state.result.outcome === "ok") {
      const item = state.result.value as { fsrs?: { reps: number } } | null;
      expect(item?.fsrs?.reps ?? 0).toBe(0);
    }
  });
});

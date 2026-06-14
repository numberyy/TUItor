import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { runForget } from "../src/index";

// `tuitor forget <track> [--yes]` end-to-end over a real daemon socket (v0.5 DATA-OWNERSHIP). The
// load-bearing safety contract: WITHOUT --yes it is a dry-run preview that deletes NOTHING; WITH --yes
// it deletes the Track and everything under it; a missing Track is a clean one-liner, never a crash.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-forget-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});
afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

const TRACK = "track:rust-ownership";

async function seed(conn: Conn): Promise<void> {
  const S = "forget-sess";
  let n = 0;
  const send = (method: string, params: Record<string, unknown>) =>
    call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `seed-${n++}`,
      caller: "renderer",
      method,
      params,
      context: { nowMs: 1000, session: S },
    });
  await send("openTrack", { id: TRACK, topic: "Rust ownership", session: S });
  await send("openSession", { id: S, track: TRACK });
  await send("upsertConcept", {
    id: "c1",
    label: "borrow checker",
    track: TRACK,
    prereqs: [],
    session: S,
  });
  await send("openActivity", { id: "a1", session: S, kind: "quiz" });
  await send("propose", {
    proposal: {
      id: "i1",
      graderType: "self_asserted",
      prompt: "What is a move?",
      body: { format: "flashcard", back: "ownership transfers" },
      hints: [
        { level: 1, text: "h1" },
        { level: 2, text: "h2" },
        { level: 3, text: "h3" },
      ],
      artifactRef: { artifact: "prefab", name: "flashcard", props: {} },
      conceptLinks: ["c1"],
      activityId: "a1",
    },
    session: S,
  });
  await send("ratify", { item: "i1", verdict: "kept" });
  await send("schedule", { item: "i1" });
}

// Capture stdout while running an action, restoring the original writer afterward.
async function capture(action: () => Promise<void>): Promise<string> {
  const printed: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout.write as unknown) = (s: string | Uint8Array) => {
    printed.push(String(s));
    return true;
  };
  try {
    await action();
  } finally {
    process.stdout.write = orig;
  }
  return printed.join("");
}

// Does the Track still exist? Asked via subjectOverview (no daemon import of internals).
async function trackExists(track: string): Promise<boolean> {
  const conn = await connectOrSpawn(env);
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "exists",
    caller: "renderer",
    method: "subjectOverview",
    params: { nowMs: 1000 },
    context: { nowMs: 1000 },
  });
  disconnect(conn);
  if (res.result.outcome !== "ok") throw new Error("overview failed");
  const ov = res.result.value as {
    subjects: { tracks: { id: string }[] }[];
    ungrouped: { id: string }[];
  };
  const all = [...ov.subjects.flatMap((s) => s.tracks), ...ov.ungrouped];
  return all.some((t) => t.id === track);
}

describe("tuitor forget <track> [--yes] — the command end to end (v0.5 DATA-OWNERSHIP)", () => {
  test("without --yes prints a dry-run preview and deletes NOTHING", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    disconnect(conn);

    const out = await capture(() => runForget(TRACK, false, env));
    expect(out).toContain("would forget");
    expect(out).toContain("1 concepts");
    expect(out).toContain("1 items");
    expect(out).toContain("--yes");
    // The Track and everything under it survive the dry run.
    expect(await trackExists(TRACK)).toBe(true);
  });

  test("with --yes deletes the Track and everything under it, printing the counts", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    disconnect(conn);

    const out = await capture(() => runForget(TRACK, true, env));
    expect(out).toContain(`forgot ${TRACK}`);
    expect(out).toContain("1 concepts, 1 items, 1 sessions");
    expect(await trackExists(TRACK)).toBe(false);
  });

  test("a missing Track is a clean dry-run one-liner (never a crash)", async () => {
    const out = await capture(() => runForget("track:ghost", false, env));
    expect(out).toContain("nothing to forget");
    expect(out).toContain("track:ghost");
  });
});

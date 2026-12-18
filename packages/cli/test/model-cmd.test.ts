import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { runModel } from "../src/index";

// `tuitor model` lines that print without a screen, over a real daemon socket (live dogfood): with no
// argument the command picks the NEWEST Track — often a fresh one with no plan yet — and must then name
// the courses that DO have a skill map instead of a dead end. An explicit course with no plan keeps the
// plain one-liner; an unknown topic lists the courses. None of these paths creates a renderer.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-model-cmd-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});
afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

const MAPPED = "track:rust-ownership";
const EMPTY = "track:spinning-beyblade";

// Track A (older, with a plan) then Track B (newer, no plan yet) — so the no-arg default resolves to B
// (mostRecentTrack is global created_ms order) while A holds the learner's real map.
async function seed(conn: Conn): Promise<void> {
  let n = 0;
  const send = async (
    caller: "agent" | "renderer",
    method: string,
    params: Record<string, unknown>,
    nowMs: number,
    session: string,
  ) => {
    const r = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `seed-${n++}`,
      caller,
      method,
      params,
      context: { nowMs, session },
    });
    if (r.result.outcome !== "ok") throw new Error(`${method}: ${JSON.stringify(r.result)}`);
  };
  const learn = { session: "sA", posture: "teach" };
  await send(
    "renderer",
    "learnTrack",
    { track: MAPPED, topic: "Rust ownership", ...learn },
    1000,
    "sA",
  );
  await send(
    "agent",
    "tutorTurn",
    {
      turn: 1,
      plan: [
        { id: "move", label: "moves" },
        { id: "borrow", label: "borrows" },
        { id: "lifetime", label: "lifetimes" },
        { id: "drop", label: "drop order" },
      ],
      question: {
        concept: "move",
        targetLevel: 1,
        form: "recall",
        kind: "free",
        text: "What happens to a String after a move?",
        modelAnswer: "the old binding can no longer be used",
      },
    },
    1001,
    "sA",
  );
  await send(
    "renderer",
    "learnTrack",
    {
      track: EMPTY,
      topic: "ANIMATE A SPINNING BEYBLADE, T3 STYLE",
      session: "sB",
      posture: "teach",
    },
    2000,
    "sB",
  );
}

// The export-cmd.test.ts stdout capture: runModel prints its empty states straight to process.stdout,
// so the test swaps the write and restores it in finally.
async function captureModel(trackArg: string | undefined): Promise<string> {
  const printed: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout.write as unknown) = (s: string | Uint8Array) => {
    printed.push(String(s));
    return true;
  };
  try {
    await runModel(trackArg, env);
  } finally {
    process.stdout.write = orig;
  }
  return printed.join("");
}

describe("tuitor model lines with no screen (never a dead end while other courses have a map)", () => {
  test("no arg + a newest course with no plan names the courses that DO have a skill map", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    disconnect(conn);

    const out = await captureModel(undefined);
    expect(out).toContain("Nothing mapped in Spinning beyblade (your most recent course) yet.");
    expect(out).toContain("  Rust ownership");
    expect(out).toContain('tuitor model "<topic>"');
  });

  test("an EXPLICIT course with no plan keeps the plain one-liner (no list)", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    disconnect(conn);

    const out = await captureModel("spinning beyblade");
    expect(out).toContain(
      "Nothing mapped in Spinning beyblade yet — continue the course to build it up.",
    );
    expect(out).not.toContain("Rust ownership");
  });

  test("an unknown topic lists the courses", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    disconnect(conn);

    const out = await captureModel("quantum chromodynamics");
    expect(out).toContain('No course matches "quantum chromodynamics". Your courses:');
    expect(out).toContain("  Rust ownership");
  });

  test("no arg + no course at all prints the start line, never a crash", async () => {
    const out = await captureModel(undefined);
    expect(out).toContain('Nothing mapped yet — run  tuitor learn "<topic>"  to start.');
  });
});
